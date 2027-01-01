import {CharacteristicValue, PlatformAccessory, Service} from 'homebridge';
import {SonosControlPlatform} from './platform.js';
import {SonosSwitch} from './SonosSwitch.js';
import {MetaDataHelper, SonosDevice, SonosEvents} from '@svrooij/sonos/lib/index.js';
import {ExtendedTransportState, PlayMode, Repeat} from '@svrooij/sonos/lib/models/index.js';
import {SonosSwitchTrack} from './SonosSwitchTrack.js';
import {PreviousDeviceState} from './PreviousDeviceState.js';
import {SpeakerPlayback} from './SpeakerPlayback.js';
import {SonosState} from '@svrooij/sonos/lib/models/sonos-state.js';
import {Track} from '@svrooij/sonos/lib/models/track.js';
import {readZoneGroups} from './zoneGroups.js';


// @svrooij/sonos 2.7.0 writes metadata values into the DIDL-Lite XML unescaped, and Sonos rejects the restore
// with "402 Invalid args" when e.g. a TuneIn cover URL contains "&" (verified on real devices).
// Fixed in 2.7.1, where escaping here as well would double-escape.
const libraryEscapesMetadata = MetaDataHelper.TrackToMetaData({Title: '&'}).includes('&amp;');

function withEscapedMetadata(state: SonosState): SonosState {
  const metadata = state.mediaInfo.CurrentURIMetaData;
  if (libraryEscapesMetadata || typeof metadata !== 'object' || metadata === null) {
    return state;
  }
  const escaped = Object.fromEntries(Object.entries(metadata)
    .map(([key, value]) => [key, typeof value === 'string' ? escapeXml(value) : value]));
  return {...state, mediaInfo: {...state.mediaInfo, CurrentURIMetaData: escaped}};
}

function escapeXml(value: string) {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

// The new Sonos app only shows metadata for tracks played from the queue (verified on real devices);
// radio stations and streams are played directly, like the Sonos app does.
const QUEUED_TRACK = /^(x-sonos-spotify:|x-sonos-http:|x-file-cifs:|https?:\/\/[^?#]+\.(mp3|m4a|aac|flac|wav|ogg)([?#]|$))/i;

function queueUri(device: SonosDevice) {
  return `x-rincon-queue:${device.Uuid}#0`;
}

// The speaker may re-encode a URI and adjust its query (e.g. the account serial "sn").
function sameTrack(uri: string | undefined, other: string | undefined) {
  const normalize = (value: string) => decodeURIComponent(value.replace(/&amp;/g, '&')).split('?')[0];
  return uri !== undefined && other !== undefined && normalize(uri) === normalize(other);
}

export class SonosControlPlatformAccessory {

  private sonosSwitchService: Service;

  private switchState = {
    playing: false,
  };



  constructor(
    private readonly platform: SonosControlPlatform,
    private readonly accessory: PlatformAccessory,
    private readonly sonosSwitch: SonosSwitch,
  ) {

    this.accessory.getService(this.platform.Service.AccessoryInformation)!
      .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Glurz')
      .setCharacteristic(this.platform.Characteristic.Model, 'Glurz-Switch')
      .setCharacteristic(this.platform.Characteristic.SerialNumber, 'Default-Serial');

    this.sonosSwitchService = this.accessory.getService(this.platform.Service.Switch) ||
      this.accessory.addService(this.platform.Service.Switch);

    this.sonosSwitchService.setCharacteristic(this.platform.Characteristic.Name, this.sonosSwitch.name);

    this.sonosSwitchService.getCharacteristic(this.platform.Characteristic.On)
      .onSet(this.setOn.bind(this))
      .onGet(this.getOn.bind(this));
  }

  private configuredDevices() {
    return this.platform.playableSonosDevices.filter(device => this.sonosSwitch.sonosDeviceNames.includes(device.Name));
  }

  private noDeviceAvailable() {
    return this.configuredDevices().length === 0;
  }

  private notRespondingError() {
    return new this.platform.api.hap.HapStatusError(this.platform.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  private warnNoDeviceAvailable() {
    this.platform.log.warn('None of the devices configured in switch "%s" was found: %s',
      this.sonosSwitch.name, this.sonosSwitch.sonosDeviceNames.join(', '));
  }

  private playOnConfiguredDevices() {
    const sonosDevices = this.configuredDevices();
    sonosDevices.forEach(device => {
      // TODO: iterate through devices in parallel.
      const randomTrack = this.sonosSwitch.tracks[Math.floor(Math.random() * this.sonosSwitch.tracks.length)];

      if (randomTrack.isNativeNotification) {
        this.playNotification(device, randomTrack);
      } else {
        this.playTrack(device, randomTrack);
      }
    });
  }

  private get playbacks() {
    return this.platform.speakerPlaybacks;
  }

  private stopOnConfiguredDevices() {
    [...this.playbacks.values()]
      .filter(playback => playback.owner === this)
      .forEach(playback => void this.stopAndRestore(playback));
  }

  private async stopAndRestore(playback: SpeakerPlayback) {
    playback.end();
    if (await this.isOwnTrackPlaying(playback, true)) {
      await this.stopOwnTrack(playback);
    }
    await this.restorePreviousState(playback);
  }

  private async stopAfterElapsed(playback: SpeakerPlayback) {
    if (!await this.isOwnTrackPlaying(playback, true)) {
      await this.releaseToUser(playback);
      return;
    }
    playback.end();
    playback.resetSwitch();
    await this.stopOwnTrack(playback);
    await this.restorePreviousState(playback);
  }

  // The user selected something else while the plugin track was playing: leave it playing and end the playback.
  // A failing query counts as the plugin track still playing, the next check (stopAfter, STOPPED, switch off) decides.
  private async releaseIfUserSwitched(playback: SpeakerPlayback) {
    if (await this.isOwnTrackPlaying(playback, true) || this.playbacks.get(playback.device.Uuid) !== playback) {
      return;
    }
    await this.releaseToUser(playback);
  }

  private async releaseToUser(playback: SpeakerPlayback) {
    this.platform.log.debug('Device "%s" plays something else, not stopping it.', playback.device.Name);
    playback.end();
    playback.resetSwitch();
    await this.restorePreviousState(playback);
  }

  // Must never reject: an unhandled rejection restarts Homebridge.
  // Play/Stop/Seek go to device.AVTransportService directly: the library's device.Play() etc. target the group
  // coordinator, which is stale right after SetAVTransportURI has taken a group member out of its group.
  private async playTrack(device: SonosDevice, track: SonosSwitchTrack) {
    let playback: SpeakerPlayback | undefined;
    let stopTimer: NodeJS.Timeout | undefined;
    const isCurrent = () => playback !== undefined && this.playbacks.get(device.Uuid) === playback;
    const ensureCurrent = () => {
      if (!isCurrent()) {
        throw new Error('taken over by another switch');
      }
    };
    const trackStoppedListener = (state: ExtendedTransportState) => {
      if (state !== 'STOPPED') {
        return;
      }
      this.platform.log.debug('Running stopped listener.');
      endPlayback();
      this.resetSwitch();
      void this.restorePreviousState(playback!, true);
    };
    // Sonos reports a new track URI when the user selects another track or source; also with every stop,
    // but the library emits the transport state first, so the stopped listener has ended the playback by then.
    const trackChangedListener = () => void this.releaseIfUserSwitched(playback!);
    const trackPlayingListener = (state: ExtendedTransportState) => {
      if (state !== 'PLAYING') {
        return;
      }
      device.Events.off(SonosEvents.CurrentTransportState, trackPlayingListener);
      device.Events.on(SonosEvents.CurrentTransportState, trackStoppedListener);
      device.Events.on(SonosEvents.CurrentTrackUri, trackChangedListener);
      if (track.stopAfter) {
        stopTimer = setTimeout(() => void this.stopAfterElapsed(playback!), track.stopAfter);
      }
    };
    const endPlayback = () => {
      device.Events.off(SonosEvents.CurrentTransportState, trackPlayingListener);
      device.Events.off(SonosEvents.CurrentTransportState, trackStoppedListener);
      device.Events.off(SonosEvents.CurrentTrackUri, trackChangedListener);
      clearTimeout(stopTimer);
    };

    try {
      if (this.sonosSwitch.onlyWhenPlaying) {
        const transportInfo = await device.AVTransportService.GetTransportInfo({ InstanceID: 0 });
        if (transportInfo.CurrentTransportState !== 'PLAYING') {
          this.resetSwitch();
          return;
        }
      }

      const previous = this.playbacks.get(device.Uuid);
      if (previous?.owner === this) {
        this.platform.log.debug('Switch "%s" is already playing on device "%s".', this.sonosSwitch.name, device.Name);
        return;
      }
      if (previous) {
        this.platform.log.debug('Switch "%s" takes over device "%s".', this.sonosSwitch.name, device.Name);
        previous.end();
        previous.resetSwitch();
      }
      playback = {
        owner: this,
        device,
        previousState: previous?.previousState ?? this.readStateAndLeaveGroup(device),
        end: endPlayback,
        resetSwitch: () => this.resetSwitch(),
      };
      this.playbacks.set(device.Uuid, playback);

      await playback.previousState;
      if (previous?.queuedTrack) {
        await this.removeQueuedTrack(previous);
      }
      ensureCurrent();
      const guessed = MetaDataHelper.GuessMetaDataAndTrackUri(track.trackUri);
      if (QUEUED_TRACK.test(guessed.trackUri)) {
        await this.startFromQueue(playback, guessed, track, ensureCurrent);
      } else {
        const played = await device.SetAVTransportURI(track.trackUri);
        this.platform.log.debug('Submitted new trackUri to device "%s" from switch "%s": %o',
          device.Name, this.sonosSwitch.name, played);
      }
      if (track.seekPosition) {
        ensureCurrent();
        await device.AVTransportService.Seek({ InstanceID: 0, Unit: 'REL_TIME', Target: track.seekPosition });
      }
      if (track.volume) {
        ensureCurrent();
        this.platform.log.debug('Setting volume on device "%s" to %d', device.Name, track.volume);
        await device.SetVolume(track.volume);
      }
      if (track.repeatContinuously && !playback.queuedTrack) {
        ensureCurrent();
        playback.changedPlayMode = true;
        await device.SetRepeat(Repeat.RepeatOne);
      }

      ensureCurrent();
      device.Events.on(SonosEvents.CurrentTransportState, trackPlayingListener);
      await device.AVTransportService.Play({ InstanceID: 0, Speed: '1' });
    } catch (error) {
      endPlayback();
      if (playback && !isCurrent()) {
        return;
      }
      this.platform.log.error('Error while playing track on device "%s": %s', device.Name, error);
      if (playback) {
        this.playbacks.delete(device.Uuid);
        await this.removeQueuedTrack(playback);
      }
      this.resetSwitch();
      return;
    }

    if (!playback.queuedTrack) {
      // Playback has started: a failure from here on must not cancel the listeners or the stopAfter timer.
      await this.rememberPlayingTrack(playback);
    }
  }

  // Appended at the end, so the positions of the user's queue entries don't change.
  private async startFromQueue(
    playback: SpeakerPlayback,
    guessed: { trackUri: string; metadata: Track | string },
    track: SonosSwitchTrack,
    ensureCurrent: () => void,
  ) {
    const device = playback.device;
    // Setting the queue again would jump to its first track, which the app shows briefly.
    const media = await device.AVTransportService.GetMediaInfo();
    if (media.CurrentURI !== queueUri(device)) {
      await device.AVTransportService.SetAVTransportURI({ InstanceID: 0, CurrentURI: queueUri(device), CurrentURIMetaData: '' });
    }
    ensureCurrent();
    // Repeat all or shuffle would continue with the user's queue instead of stopping after the plugin track.
    // Set before adding: with shuffle, the returned track number refers to the shuffled order (verified on real devices).
    playback.changedPlayMode = true;
    const playMode = track.repeatContinuously ? PlayMode.RepeatOne : PlayMode.Normal;
    await device.AVTransportService.SetPlayMode({ InstanceID: 0, NewPlayMode: playMode });
    ensureCurrent();
    const added = await device.AVTransportService.AddURIToQueue({
      InstanceID: 0,
      EnqueuedURI: guessed.trackUri,
      EnqueuedURIMetaData: guessed.metadata,
      DesiredFirstTrackNumberEnqueued: 0,
      EnqueueAsNext: false,
    });
    playback.queuedTrack = { uri: guessed.trackUri, position: added.FirstTrackNumberEnqueued };
    this.platform.log.debug('Added track of switch "%s" to the queue of device "%s" at position %d.',
      this.sonosSwitch.name, device.Name, added.FirstTrackNumberEnqueued);
    ensureCurrent();
    await device.AVTransportService.Seek({ InstanceID: 0, Unit: 'TRACK_NR', Target: String(added.FirstTrackNumberEnqueued) });
  }

  private async rememberPlayingTrack(playback: SpeakerPlayback) {
    const device = playback.device;
    try {
      const info = await device.AVTransportService.GetMediaInfo();
      this.platform.log.debug('Stored trackFromNotification %s on device "%s"', info.CurrentURI, device.Name);
      playback.pluginTrackUri = info.CurrentURI;
    } catch (error) {
      this.platform.log.error('Could not determine the playing track on device "%s", the previous state won\'t be restored: %s',
        device.Name, error);
    }
  }

  // When queue playback stops, whether at the end of the queue or by a Stop command, Sonos jumps back to
  // track 1 at 0:00:00 and keeps the queue as source (verified on real devices). The plugin track is the last
  // one, so this is how the plugin track ending by itself looks. Selecting another source changes the source;
  // selecting another queue track or pausing doesn't report STOPPED.
  private async hasQueueEnded(playback: SpeakerPlayback) {
    if (!playback.queuedTrack) {
      return false;
    }
    const device = playback.device;
    const media = await device.AVTransportService.GetMediaInfo();
    if (media.CurrentURI !== queueUri(device)) {
      return false;
    }
    const position = await device.AVTransportService.GetPositionInfo();
    return position.Track === 1 && position.RelTime === '0:00:00';
  }

  // Whether the plugin track is playing right now: in the queue at its own position, or as the transport URI.
  // With "fallback", a failing query counts as the plugin track still playing.
  private async isOwnTrackPlaying(playback: SpeakerPlayback, fallback?: boolean) {
    const device = playback.device;
    try {
      if (playback.queuedTrack) {
        const position = await device.AVTransportService.GetPositionInfo();
        return position.Track === playback.queuedTrack.position && sameTrack(position.TrackURI, playback.queuedTrack.uri);
      }
      if (playback.pluginTrackUri === undefined) {
        return fallback ?? false;
      }
      const info = await device.AVTransportService.GetMediaInfo();
      return info.CurrentURI === playback.pluginTrackUri;
    } catch (error) {
      if (fallback === undefined) {
        throw error;
      }
      this.platform.log.error('Could not determine the playing track on device "%s": %s', device.Name, error);
      return fallback;
    }
  }

  // Only removes the entry if it is still the plugin track, in case the queue was changed in the meantime.
  private async removeQueuedTrack(playback: SpeakerPlayback) {
    const queued = playback.queuedTrack;
    if (!queued) {
      return;
    }
    playback.queuedTrack = undefined;
    const device = playback.device;
    try {
      const entry = await device.ContentDirectoryService.BrowseParsed({
        ObjectID: 'Q:0', BrowseFlag: 'BrowseDirectChildren', Filter: '*',
        StartingIndex: queued.position - 1, RequestedCount: 1, SortCriteria: '',
      });
      const entryUri = Array.isArray(entry.Result) ? entry.Result[0]?.TrackUri : undefined;
      if (!sameTrack(entryUri, queued.uri)) {
        this.platform.log.warn('The queue of device "%s" has changed, the track of switch "%s" was not removed from it.',
          device.Name, this.sonosSwitch.name);
        return;
      }
      await device.AVTransportService.RemoveTrackFromQueue({ InstanceID: 0, ObjectID: `Q:0/${queued.position}`, UpdateID: 0 });
    } catch (error) {
      this.platform.log.error('Could not remove the track from the queue of device "%s": %s', device.Name, error);
    }
  }

  // Restores the full previous state only if the plugin track was still playing at the end ("own track");
  // otherwise the user chose something else meanwhile, and only volume and play mode are put back.
  // "afterStopped": called because the speaker reported STOPPED.
  private async restorePreviousState(playback: SpeakerPlayback, afterStopped = false) {
    const device = playback.device;
    if (this.playbacks.get(device.Uuid) !== playback) {
      return;
    }
    this.playbacks.delete(device.Uuid);
    if (!playback.pluginTrackUri && !playback.queuedTrack) {
      return;
    }

    try {
      const previousState = await playback.previousState;
      // After a stop, the queue position no longer tells whether the plugin track was playing (see hasQueueEnded),
      // so ending it by the plugin itself and the end of the queue count as the plugin track having played.
      const ownTrack = playback.stoppedOwnTrack
        || (afterStopped && await this.hasQueueEnded(playback))
        || await this.isOwnTrackPlaying(playback);
      const playedFromQueue = playback.queuedTrack !== undefined;
      await this.removeQueuedTrack(playback);
      const attempt = <T>(step: () => Promise<T>) => step().catch(error => {
        this.platform.log.error('Restore failed on device "%s": %s', device.Name, error);
        return undefined;
      });
      if (ownTrack && previousState.groupHandedOverTo) {
        // The group kept playing on the other member, the speaker's own previous source is no longer relevant.
        await attempt(() => device.SetVolume(previousState.sonosState.volume));
        await attempt(() => this.rejoinGroup(device, previousState.groupHandedOverTo!));
      } else if (ownTrack) {
        // track finished playing or manually stopped
        await attempt(() => this.restorePlayMode(device, previousState.playMode));
        let sonosState = previousState.sonosState;
        if (playedFromQueue && sonosState.mediaInfo.CurrentURI === queueUri(device)) {
          sonosState = await attempt(() => this.restoreQueuePosition(device, previousState)) ?? sonosState;
        }
        await attempt(() => device.RestoreState(withEscapedMetadata(sonosState), 60));
      } else {
        // new track selected. Only restore previous volume.
        await attempt(() => device.SetVolume(previousState.sonosState.volume));
        if (playback.changedPlayMode) {
          await attempt(() => this.restorePlayMode(device, previousState.playMode));
        }
      }
    } catch (error) {
      this.platform.log.error('Restore failed on device "%s": %s', device.Name, error);
    }
  }

  // Turning shuffle back on reshuffles the queue, so the previous track is looked up by URI in the new order.
  // RestoreState only selects a track above 1, so the track is selected here.
  private async restoreQueuePosition(device: SonosDevice, previousState: PreviousDeviceState): Promise<SonosState> {
    const positionInfo = previousState.sonosState.positionInfo;
    let track = positionInfo.Track;
    if (previousState.playMode.startsWith('SHUFFLE')) {
      track = await this.findInQueue(device, positionInfo.TrackURI) ?? track;
    }
    await device.AVTransportService.Seek({ InstanceID: 0, Unit: 'TRACK_NR', Target: String(track) });
    return {...previousState.sonosState, positionInfo: {...positionInfo, Track: track}};
  }

  private async findInQueue(device: SonosDevice, uri: string) {
    const pageSize = 100;
    for (let start = 0; ; start += pageSize) {
      const page = await device.ContentDirectoryService.BrowseParsed({
        ObjectID: 'Q:0', BrowseFlag: 'BrowseDirectChildren', Filter: '*',
        StartingIndex: start, RequestedCount: pageSize, SortCriteria: '',
      });
      const entries = Array.isArray(page.Result) ? page.Result : [];
      const index = entries.findIndex(entry => sameTrack(entry.TrackUri, uri));
      if (index >= 0) {
        return start + index + 1;
      }
      if (entries.length < pageSize) {
        return undefined;
      }
    }
  }

  private async restorePlayMode(device: SonosDevice, playMode: PlayMode) {
    const current = await device.AVTransportService.GetTransportSettings({ InstanceID: 0 });
    if (current.PlayMode !== playMode) {
      await device.AVTransportService.SetPlayMode({ InstanceID: 0, NewPlayMode: playMode });
    }
  }

  // A queue track is paused, not stopped: after a stop in the middle of a Spotify track, the restored track plays the
  // plugin track's audio, although Sonos and the app show the restored one (verified on real devices).
  private async stopOwnTrack(playback: SpeakerPlayback) {
    playback.stoppedOwnTrack = true;
    const device = playback.device;
    try {
      if (playback.queuedTrack) {
        await device.AVTransportService.Pause({ InstanceID: 0 });
      } else {
        await device.AVTransportService.Stop({ InstanceID: 0 });
      }
    } catch (error) {
      this.platform.log.error('Error while stopping device "%s": %s', device.Name, error);
    }
  }

  // Deferred: HAP stores a written value only after onSet has resolved, which would overwrite an earlier reset.
  private resetSwitch() {
    this.switchState.playing = false;
    setImmediate(() => this.sonosSwitchService.getCharacteristic(this.platform.Characteristic.On).updateValue(false));
  }

  private async readStateAndLeaveGroup(device: SonosDevice): Promise<PreviousDeviceState> {
    const sonosState = await device.GetState();
    const {PlayMode: playMode} = await device.AVTransportService.GetTransportSettings({ InstanceID: 0 });
    this.platform.log.debug('Stored current state of device "%s" for later restore: %s', device.Name, JSON.stringify(sonosState));
    return {sonosState, playMode, groupHandedOverTo: await this.leaveGroupAsCoordinator(device)};
  }

  // A new source on the group coordinator plays on the whole group. Handing the group over first keeps it
  // playing on another member (verified on real devices; BecomeCoordinatorOfStandaloneGroup stops it instead).
  private async leaveGroupAsCoordinator(device: SonosDevice) {
    const groups = await readZoneGroups(device);
    const successor = groups.find(group => group.coordinator === device.Uuid)
      ?.members.find(member => member.uuid !== device.Uuid);
    if (!successor) {
      return undefined;
    }
    await device.AVTransportService.DelegateGroupCoordinationTo({
      InstanceID: 0, NewCoordinator: successor.uuid, RejoinGroup: false,
    });
    this.platform.log.debug('Device "%s" handed its group over to "%s".', device.Name, successor.name);
    return successor.uuid;
  }

  // Joins the group the former member is in now, as a member. Taking coordination back is unreliable: Sonos sometimes
  // continues with the speaker's own queue instead, which the plugin's stop has reset to track 1 (verified on real devices).
  private async rejoinGroup(device: SonosDevice, formerMemberUuid: string) {
    const groups = await readZoneGroups(device);
    const group = groups.find(candidate => candidate.members.some(member => member.uuid === formerMemberUuid));
    if (!group || group.coordinator === device.Uuid) {
      return;
    }
    await device.AVTransportService.SetAVTransportURI({
      InstanceID: 0, CurrentURI: `x-rincon:${group.coordinator}`, CurrentURIMetaData: '',
    });
    this.platform.log.debug('Device "%s" rejoined the group of "%s".', device.Name,
      group.members.find(member => member.uuid === group.coordinator)?.name ?? group.coordinator);
  }

  private playNotification(device: SonosDevice, randomTrack: SonosSwitchTrack) {
    device.PlayNotificationAudioClip({
      trackUri: randomTrack.trackUri,
      onlyWhenPlaying: this.sonosSwitch.onlyWhenPlaying,
      volume: randomTrack.volume,
    }).then(played => {
      this.platform.log.debug('Submitted notification to device "%s" from switch "%s": %o',
        device.Name, this.sonosSwitch.name, played);
    }).catch(error => {
      this.platform.log.error('Error while playing notification on device "%s": %s', device.Name, error);
    }).finally(() => this.resetSwitch());
  }

  turnOnByCron() {
    if (this.noDeviceAvailable()) {
      this.warnNoDeviceAvailable();
      return;
    }
    this.sonosSwitchService.getCharacteristic(this.platform.Characteristic.On).updateValue(true);
    this.switchState.playing = true;
    this.playOnConfiguredDevices();
  }

  // Throwing makes the Home app show "No Response"; HAP then keeps the switch off.
  async setOn(value: CharacteristicValue) {
    if (value && this.noDeviceAvailable()) {
      this.warnNoDeviceAvailable();
      throw this.notRespondingError();
    }
    this.switchState.playing = value as boolean;
    if (value) {
      this.playOnConfiguredDevices();
    } else {
      this.stopOnConfiguredDevices();
    }
  }

  async getOn(): Promise<CharacteristicValue> {
    if (this.noDeviceAvailable()) {
      throw this.notRespondingError();
    }
    return this.switchState.playing;
  }

}
