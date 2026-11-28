import {API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig, Service, Characteristic} from 'homebridge';

import {PLATFORM_NAME, PLUGIN_NAME} from './settings.js';
import {SonosControlPlatformAccessory} from './platformAccessory.js';
import {SpeakerPlayback} from './SpeakerPlayback.js';
import {SonosDevice, SonosEvents, SonosManager} from '@svrooij/sonos/lib/index.js';
import {SonosSwitch} from './SonosSwitch.js';
import {PluginConfiguration} from './PluginConfiguration.js';
import {Track} from '@svrooij/sonos/lib/models/index.js';
import { CronJob } from 'cron';


export class SonosControlPlatform implements DynamicPlatformPlugin {

  // Read live at trigger time: the library keeps devices and group membership up to date.
  get playableSonosDevices(): Array<SonosDevice> {
    return [this.sonosManager, this.secondarySonosManager]
      .flatMap(manager => this.devicesOf(manager))
      .filter(device => !this.isStereoPartner(device));
  }

  // Shared by all switches, so a switch taking over a speaker restores the state from before the first plugin track.
  readonly speakerPlaybacks = new Map<string, SpeakerPlayback>();

  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;

  private readonly accessories: PlatformAccessory[] = [];
  private readonly sonosManager: SonosManager;
  private readonly secondarySonosManager: SonosManager | undefined;
  private readonly registeredDevices = new WeakSet<SonosDevice>();
  private readonly pluginConfiguration: PluginConfiguration;
  private cronJobs: Array<CronJob> = [];

  constructor(
    public readonly log: Logging,
    public readonly config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.sonosManager = new SonosManager();
    try {
      this.pluginConfiguration = this.parseConfiguration();
    } catch (error) {
      this.log.error('Could not read the configuration, no switches are set up: %s', error instanceof Error ? error.message : error);
      this.pluginConfiguration = {switches: [], invalidSwitchNames: [], sonosDeviceIp: undefined, secondarySonosDeviceIp: undefined};
      return;
    }
    if (this.pluginConfiguration.secondarySonosDeviceIp) {
      this.secondarySonosManager = new SonosManager();
    }

    this.discoverSonosDevices()
      .then((successful) => {
        if (!successful) {
          this.log.error('Failed to discover Sonos devices.');
        }
      });

    this.log.debug('Finished initializing platform:', this.config.name);

    // log.success only exists since Homebridge 1.8.0
    if (!log.success) {
      log.success = log.info;
    }

    this.api.on('didFinishLaunching', () => {
      log.debug('Executed didFinishLaunching callback');
      this.restoreOrRegisterSwitches();
    });

    this.api.on('shutdown', this.shutdown.bind(this));
  }

  configureAccessory(accessory: PlatformAccessory) {
    this.log.info('Loading accessory from cache:', accessory.displayName);
    this.accessories.push(accessory);
  }

  private devicesOf(manager: SonosManager | undefined): Array<SonosDevice> {
    try {
      return manager ? [...manager.Devices] : [];
    } catch {
      return []; // Devices throws before a successful discovery
    }
  }

  // The second speaker of a stereo pair is listed as a group member with the same name as its coordinator.
  private isStereoPartner(device: SonosDevice) {
    return !device.IsCoordinator && device.Coordinator.Name === device.Name;
  }

  private registerDevice(device: SonosDevice) {
    if (this.registeredDevices.has(device)) {
      return;
    }
    this.registeredDevices.add(device);
    this.log.info('Found device "%s" in group "%s". Is coordinator: %s',
      device.Name, device.GroupName ?? 'No group', device.IsCoordinator);
    device.Events.on(SonosEvents.CurrentTransportState, (state: string) => {
      this.log.debug('Transport state changed to %s on device "%s"', state, device.Name);
    });
    device.Events.on(SonosEvents.CurrentTrackMetadata, (data: Track) => {
      this.log.debug('Current track metadata on device "%s": %s', device.Name, JSON.stringify(data));
    });
  }

  private watchDevices(manager: SonosManager) {
    this.devicesOf(manager).forEach(device => this.registerDevice(device));
    manager.OnNewDevice(device => this.registerDevice(device));
  }

  async discoverSonosDevices(): Promise<boolean> {
    try {
      if (this.pluginConfiguration.sonosDeviceIp) {
        this.log.info('Discovering Sonos devices by IP %s...', this.pluginConfiguration.sonosDeviceIp);
        await this.sonosManager.InitializeFromDevice(this.pluginConfiguration.sonosDeviceIp);
      } else {
        this.log.info('Initializing Sonos by auto discovery...');
        await this.sonosManager.InitializeWithDiscovery(10);
      }
      this.watchDevices(this.sonosManager);

      if (this.secondarySonosManager && this.pluginConfiguration.secondarySonosDeviceIp) {
        try {
          this.log.info('Discovering Sonos additional devices by secondary IP %s...', this.pluginConfiguration.secondarySonosDeviceIp);
          await this.secondarySonosManager.InitializeFromDevice(this.pluginConfiguration.secondarySonosDeviceIp);
          this.watchDevices(this.secondarySonosManager);
        } catch (error) {
          this.log.error('Error while discovering S1 devices: ', error);
        }
      }

      if (this.playableSonosDevices.length === 0) {
        this.log.warn('No Sonos devices found.');
        return false;
      }
      return true;
    } catch (error) {
      this.log.error('Error while discovering devices: ', error);
      return false;
    }
  }

  // config.schema.json only guards the UI form; a hand-edited config.json reaches the plugin unchecked.
  private findSwitchProblem(configuredSwitch: { sonosDeviceNames?: unknown, tracks?: unknown }) {
    if (!Array.isArray(configuredSwitch.sonosDeviceNames) || configuredSwitch.sonosDeviceNames.length === 0) {
      return 'no Sonos device configured';
    }
    if (!Array.isArray(configuredSwitch.tracks) || configuredSwitch.tracks.length === 0) {
      return 'no tracks configured';
    }
    if (configuredSwitch.tracks.some(track => !track?.trackUri)) {
      return 'a track has no trackUri';
    }
    return undefined;
  }

  restoreOrRegisterSwitches() {
    const configuredUUIDs: string[] = [];
    for (const configuredSwitch of this.pluginConfiguration.switches) {
      const uuid = this.api.hap.uuid.generate(configuredSwitch.name);
      configuredUUIDs.push(uuid);

      const existingAccessory = this.accessories.find(accessory => accessory.UUID === uuid);

      let platformAccessory: SonosControlPlatformAccessory;
      if (existingAccessory) {
        this.log.debug('Restoring existing accessory from cache:', existingAccessory.displayName);
        platformAccessory= new SonosControlPlatformAccessory(this, existingAccessory, configuredSwitch);
      } else {
        this.log.debug('Adding new accessory:', configuredSwitch.name);
        const accessory = new this.api.platformAccessory(configuredSwitch.name, uuid);
        accessory.context.device = configuredSwitch;
        platformAccessory= new SonosControlPlatformAccessory(this, accessory, configuredSwitch);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }

      configuredSwitch.cronExpressions.forEach((cronExpression) => {
        try {
          const job = CronJob.from({
            cronTime: cronExpression,
            onTick: () => {
              this.log.debug('Switch %s triggered by cron expression.', configuredSwitch.name);
              platformAccessory.turnOnByCron();
            },
            start: true,
          });
          this.cronJobs.push(job);
        } catch (_error) {
          this.log.error('Failed to parse cronExpression: %s', cronExpression);
        }
      });
    }

    for (const name of this.pluginConfiguration.invalidSwitchNames) {
      const cachedAccessory = this.accessories.find(accessory => accessory.UUID === this.api.hap.uuid.generate(name));
      if (cachedAccessory) {
        configuredUUIDs.push(cachedAccessory.UUID);
        this.showNoResponse(cachedAccessory);
      }
    }

    this.accessories.forEach(accessory => {
      if (!configuredUUIDs.includes(accessory.UUID)) {
        this.log.debug(`🗑 Removing non-existing accessory: ${accessory.displayName}`);
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }
    });
  }

  // Kept instead of removed, so the user's automations survive until the config is fixed.
  private showNoResponse(accessory: PlatformAccessory) {
    const notResponding = () => {
      throw new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
    };
    accessory.getService(this.Service.Switch)?.getCharacteristic(this.Characteristic.On)
      .onGet(notResponding)
      .onSet(notResponding);
  }

  parseConfiguration(): PluginConfiguration {
    const switches: Array<SonosSwitch> = [];
    // TODO: validate configuration
    const invalidSwitchNames: string[] = [];
    const seenNames = new Set<string>();
    if (this.config.notificationSwitches || this.config.trackSwitches) {
      throw new Error('Config schema has changed with version 1.0. Please refer to the documentation.');
    }
    const hasLegacyCronExpression = this.config.switches?.some(
      (configuredSwitch: { cronExpression?: string }) => Boolean(configuredSwitch.cronExpression),
    );
    if (hasLegacyCronExpression) {
      this.log.warn('A legacy "cronExpression" configuration was detected. Please migrate from "cronExpression" to "cronExpressions".');
    }
    // TODO: add boolean to not restore state (for tracks)
    this.config.switches?.forEach((configuredSwitch: {
      name: string;
      sonosDeviceNames: string[];
      onlyWhenPlaying: boolean;
      // legacy property
      cronExpression?: string;
      cronExpressions?: string[];
      tracks: {
        trackUri: string;
        volume?: number;
        nativeNotification: boolean;
        seekPosition?: string;
        stopAfter?: number;
        repeatContinuously?: boolean;
      }[];
    }) => {
      if (!configuredSwitch.name) {
        this.log.error('A switch without a name is skipped.');
        return;
      }
      // The accessory UUID is derived from the name; the first switch keeps the accessory.
      if (seenNames.has(configuredSwitch.name)) {
        this.log.error('Switch "%s" is skipped: %s.', configuredSwitch.name, 'another switch has the same name');
        return;
      }
      seenNames.add(configuredSwitch.name);
      const problem = this.findSwitchProblem(configuredSwitch);
      if (problem) {
        this.log.error('Switch "%s" is skipped: %s.', configuredSwitch.name, problem);
        invalidSwitchNames.push(configuredSwitch.name);
        return;
      }
      switches.push({
        name: configuredSwitch.name,
        sonosDeviceNames: configuredSwitch.sonosDeviceNames,
        onlyWhenPlaying: configuredSwitch.onlyWhenPlaying,
        cronExpressions: configuredSwitch.cronExpressions ??
          (configuredSwitch.cronExpression ? [configuredSwitch.cronExpression] : []),
        tracks: configuredSwitch.tracks.map(configTrack => ({
          trackUri: configTrack.trackUri,
          volume: this.getValidVolume(configTrack),
          isNativeNotification: configTrack.nativeNotification,
          seekPosition: this.getValidSeekPosition(configTrack),
          stopAfter: this.getValidStopAfter(configTrack),
          repeatContinuously: configTrack.repeatContinuously ?? false,
        })),
      });
    });

    return {
      switches: switches,
      invalidSwitchNames: invalidSwitchNames,
      sonosDeviceIp: this.getValidSonosDeviceIp(),
      secondarySonosDeviceIp: this.getValidSecondarySonosDeviceIp(),
    };
  }

  private getValidStopAfter(configTrack: {
    trackUri: string;
    volume?: number;
    nativeNotification: boolean;
    seekPosition?: string;
    stopAfter?: number;
  }) {
    if (configTrack.stopAfter && (configTrack.stopAfter < 1)) {
      this.log.error('stopAfter: %d is an invalid stopAfter value.', configTrack.stopAfter);
      throw Error();
    }
    return configTrack.stopAfter;
  }

  private getValidSeekPosition(configTrack: {
    trackUri: string;
    volume?: number;
    nativeNotification: boolean;
    seekPosition?: string;
    stopAfter?: number;
  }) {
    if(configTrack.seekPosition &&
      !/^[0-9]{2}:[0-9]{2}:[0-9]{2}$/.test(configTrack.seekPosition)) {
      this.log.error('seekPosition: %s is not a valid seek position.', configTrack.seekPosition);
      throw Error();
    }
    return configTrack.seekPosition;
  }

  private getValidVolume(configTrack: {
    trackUri: string;
    volume?: number;
    nativeNotification: boolean;
    seekPosition?: string;
    stopAfter?: number;
  }) {
    if (configTrack.volume && (configTrack.volume < 1 || configTrack.volume > 100)) {
      this.log.error('volume: %d is an invalid volume value.', configTrack.volume);
      throw Error();
    }
    return configTrack.volume;
  }

  private getValidSonosDeviceIp() {
    if(this.config.sonosDeviceIp && (!(typeof this.config.sonosDeviceIp === 'string') ||
      !/^(\d{1,3}\.){3}\d{1,3}$/.test(this.config.sonosDeviceIp))) {
      this.log.error('sonosDeviceIp: %s is not a valid IPv4 address.', this.config.sonosDeviceIp);
      throw Error();
    }
    return this.config.sonosDeviceIp;
  }

  private getValidSecondarySonosDeviceIp() {
    if(this.config.secondarySonosDeviceIp && (!(typeof this.config.secondarySonosDeviceIp === 'string') ||
      !/^(\d{1,3}\.){3}\d{1,3}$/.test(this.config.secondarySonosDeviceIp))) {
      this.log.error('secondarySonosDeviceIp: %s is not a valid IPv4 address.', this.config.secondarySonosDeviceIp);
      throw Error();
    }
    return this.config.secondarySonosDeviceIp;
  }

  shutdown() {
    this.log.info('Shutting down platform...');
    this.sonosManager.CancelSubscription();
    this.secondarySonosManager?.CancelSubscription();
    this.log.debug('Stopping %d cron jobs...', this.cronJobs.length);
    this.cronJobs.forEach(cronJob => {
      cronJob.stop();
    });
  }

}
