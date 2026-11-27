import {CharacteristicValue, PlatformAccessory, Service} from 'homebridge';
import {SonosControlPlatform} from './platform.js';
import {SonosSwitch} from './SonosSwitch.js';
import {SonosDevice, SonosEvents} from '@svrooij/sonos/lib/index.js';
import { Repeat } from '@svrooij/sonos/lib/models/index.js';
import {ExtendedTransportState} from '@svrooij/sonos/lib/models/index.js';
import {SonosSwitchTrack} from './SonosSwitchTrack.js';
import {PreviousDeviceState} from './PreviousDeviceState.js';


export class SonosControlPlatformAccessory {

  private sonosSwitchService: Service;

  private switchState = {
    playing: false,
  };

  private previousDeviceState: Map<string, PreviousDeviceState | undefined> = new Map();
  private trackFromNotification: Map<string, string | undefined> = new Map();
  private deviceStopTimers: Map<string, NodeJS.Timeout | undefined> = new Map();
  private activePlayback: Map<string, () => Promise<void>> = new Map();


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
    this.previousDeviceState.clear();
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

  private stopOnConfiguredDevices() {
    [...this.activePlayback.values()].forEach(stop => void stop());
  }

  // Must never reject: an unhandled rejection restarts Homebridge.
  // Play/Stop/Seek go to device.AVTransportService directly: the library's device.Play() etc. target the group
  // coordinator, which is stale right after SetAVTransportURI has taken a group member out of its group.
  private async playTrack(device: SonosDevice, track: SonosSwitchTrack) {
    const trackStoppedListener = (state: ExtendedTransportState) => {
      if (state !== 'STOPPED') {
        return;
      }
      this.platform.log.debug('Running stopped listener.');
      endPlayback();
      this.resetSwitch();
      void this.restorePreviousState(device);
    };
    const trackPlayingListener = (state: ExtendedTransportState) => {
      if (state !== 'PLAYING') {
        return;
      }
      device.Events.off(SonosEvents.CurrentTransportState, trackPlayingListener);
      device.Events.on(SonosEvents.CurrentTransportState, trackStoppedListener);
      if (track.stopAfter) {
        const timer = setTimeout(() => void this.stopDevice(device), track.stopAfter);
        this.deviceStopTimers.set(device.Uuid, timer);
      }
    };
    const endPlayback = () => {
      device.Events.off(SonosEvents.CurrentTransportState, trackPlayingListener);
      device.Events.off(SonosEvents.CurrentTransportState, trackStoppedListener);
      this.clearStopTimer(device);
      this.activePlayback.delete(device.Uuid);
    };

    try {
      if (this.sonosSwitch.onlyWhenPlaying) {
        const transportInfo = await device.AVTransportService.GetTransportInfo({ InstanceID: 0 });
        if (transportInfo.CurrentTransportState !== 'PLAYING') {
          this.resetSwitch();
          return;
        }
      }

      this.activePlayback.set(device.Uuid, async () => {
        endPlayback();
        await this.stopDevice(device);
        await this.restorePreviousState(device);
      });
      await this.savePreviousState(device);
      const played = await device.SetAVTransportURI(track.trackUri);
      this.platform.log.debug('Submitted new trackUri to device "%s" from switch "%s": %o',
        device.Name, this.sonosSwitch.name, played);
      if (track.seekPosition) {
        await device.AVTransportService.Seek({ InstanceID: 0, Unit: 'REL_TIME', Target: track.seekPosition });
      }
      if (track.volume) {
        this.platform.log.debug('Setting volume on device "%s" to %d', device.Name, track.volume);
        await device.SetVolume(track.volume);
      }
      if (track.repeatContinuously) {
        await device.SetRepeat(Repeat.RepeatOne);
      }

      device.Events.on(SonosEvents.CurrentTransportState, trackPlayingListener);
      await device.AVTransportService.Play({ InstanceID: 0, Speed: '1' });
    } catch (error) {
      this.platform.log.error('Error while playing track on device "%s": %s', device.Name, error);
      endPlayback();
      this.resetSwitch();
      return;
    }

    // Playback has started: a failure from here on must not cancel the listeners or the stopAfter timer.
    await this.rememberPlayingTrack(device);
  }

  private async rememberPlayingTrack(device: SonosDevice) {
    try {
      const info = await device.AVTransportService.GetMediaInfo();
      this.platform.log.debug('Stored trackFromNotification %s on device "%s"', info.CurrentURI, device.Name);
      this.trackFromNotification.set(device.Uuid, info.CurrentURI);
    } catch (error) {
      this.platform.log.error('Could not determine the playing track on device "%s", the previous state won\'t be restored: %s',
        device.Name, error);
    }
  }

  private async restorePreviousState(device: SonosDevice) {
    const previousState = this.previousDeviceState.get(device.Uuid);
    if (!previousState) {
      return;
    }
    this.previousDeviceState.set(device.Uuid, undefined);
    const notificationTrackId = this.trackFromNotification.get(device.Uuid);
    if (!notificationTrackId) {
      return;
    }

    try {
      const info = await device.AVTransportService.GetMediaInfo();
      if (notificationTrackId === info.CurrentURI) {
        // track finished playing or manually stopped
        const results = await Promise.allSettled([
          device.RestoreState(previousState.sonosState, 60),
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

  private clearStopTimer(device: SonosDevice) {
    const timer = this.deviceStopTimers.get(device.Uuid);
    if (timer) {
      clearTimeout(timer);
      this.deviceStopTimers.delete(device.Uuid);
    }
  }

  // Deferred: HAP stores a written value only after onSet has resolved, which would overwrite an earlier reset.
  private resetSwitch() {
    this.switchState.playing = false;
    setImmediate(() => this.sonosSwitchService.getCharacteristic(this.platform.Characteristic.On).updateValue(false));
  }

  private async savePreviousState(device: SonosDevice) {
    const previousState = this.previousDeviceState.get(device.Uuid);
    if (previousState === undefined) {
      const deviceState = await device.GetState();
      const repeatMode = await device.GetRepeat();
      this.previousDeviceState.set(device.Uuid, {sonosState: deviceState, repeatMode: repeatMode});
      this.platform.log.debug('Stored current state of device "%s" for later restore: %s', device.Name, JSON.stringify(deviceState));
    }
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
