import {CharacteristicValue, PlatformAccessory, Service} from 'homebridge';
import {SonosControlPlatform} from './platform.js';
import {SonosSwitch} from './SonosSwitch.js';
import {MetaDataHelper, SonosDevice, SonosEvents} from '@svrooij/sonos/lib/index.js';
import { Repeat } from '@svrooij/sonos/lib/models/index.js';
import {ExtendedTransportState} from '@svrooij/sonos/lib/models/index.js';
import {SonosSwitchTrack} from './SonosSwitchTrack.js';
import {PreviousDeviceState} from './PreviousDeviceState.js';
import {SpeakerPlayback} from './SpeakerPlayback.js';
import {SonosState} from '@svrooij/sonos/lib/models/sonos-state.js';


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
    await this.stopDevice(playback.device);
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
      void this.restorePreviousState(playback!);
    };
    const trackPlayingListener = (state: ExtendedTransportState) => {
      if (state !== 'PLAYING') {
        return;
      }
      device.Events.off(SonosEvents.CurrentTransportState, trackPlayingListener);
      device.Events.on(SonosEvents.CurrentTransportState, trackStoppedListener);
      if (track.stopAfter) {
        stopTimer = setTimeout(() => void this.stopDevice(device), track.stopAfter);
      }
    };
    const endPlayback = () => {
      device.Events.off(SonosEvents.CurrentTransportState, trackPlayingListener);
      device.Events.off(SonosEvents.CurrentTransportState, trackStoppedListener);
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
        previousState: previous?.previousState ?? this.readState(device),
        end: endPlayback,
        resetSwitch: () => this.resetSwitch(),
      };
      this.playbacks.set(device.Uuid, playback);

      await playback.previousState;
      ensureCurrent();
      const played = await device.SetAVTransportURI(track.trackUri);
      this.platform.log.debug('Submitted new trackUri to device "%s" from switch "%s": %o',
        device.Name, this.sonosSwitch.name, played);
      if (track.seekPosition) {
        ensureCurrent();
        await device.AVTransportService.Seek({ InstanceID: 0, Unit: 'REL_TIME', Target: track.seekPosition });
      }
      if (track.volume) {
        ensureCurrent();
        this.platform.log.debug('Setting volume on device "%s" to %d', device.Name, track.volume);
        await device.SetVolume(track.volume);
      }
      if (track.repeatContinuously) {
        ensureCurrent();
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
      }
      this.resetSwitch();
      return;
    }

    // Playback has started: a failure from here on must not cancel the listeners or the stopAfter timer.
    await this.rememberPlayingTrack(playback);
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

  private async restorePreviousState(playback: SpeakerPlayback) {
    const device = playback.device;
    if (this.playbacks.get(device.Uuid) !== playback) {
      return;
    }
    this.playbacks.delete(device.Uuid);
    if (!playback.pluginTrackUri) {
      return;
    }

    try {
      const previousState = await playback.previousState;
      const info = await device.AVTransportService.GetMediaInfo();
      if (playback.pluginTrackUri === info.CurrentURI) {
        // track finished playing or manually stopped
        const results = await Promise.allSettled([
          device.RestoreState(withEscapedMetadata(previousState.sonosState), 60),
          device.SetRepeat(previousState.repeatMode),
        ]);
        results
          .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
          .forEach(result => this.platform.log.error('Restore failed on device "%s": %s', device.Name, result.reason));
      } else {
        // new track selected. Only restore previous volume.
        await device.SetVolume(previousState.sonosState.volume);
      }
    } catch (error) {
      this.platform.log.error('Restore failed on device "%s": %s', device.Name, error);
    }
  }

  private async stopDevice(device: SonosDevice) {
    try {
      await device.AVTransportService.Stop({ InstanceID: 0 });
    } catch (error) {
      this.platform.log.error('Error while stopping device "%s": %s', device.Name, error);
    }
  }

  // Deferred: HAP stores a written value only after onSet has resolved, which would overwrite an earlier reset.
  private resetSwitch() {
    this.switchState.playing = false;
    setImmediate(() => this.sonosSwitchService.getCharacteristic(this.platform.Characteristic.On).updateValue(false));
  }

  private async readState(device: SonosDevice): Promise<PreviousDeviceState> {
    const sonosState = await device.GetState();
    const repeatMode = await device.GetRepeat();
    this.platform.log.debug('Stored current state of device "%s" for later restore: %s', device.Name, JSON.stringify(sonosState));
    return {sonosState, repeatMode};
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
