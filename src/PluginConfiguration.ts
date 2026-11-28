import {SonosSwitch} from './SonosSwitch.js';

export interface PluginConfiguration {
  sonosDeviceIp: string | undefined;
  secondarySonosDeviceIp: string | undefined;
  switches: Array<SonosSwitch>;
  // Skipped because of a config error; their HomeKit accessories are kept.
  invalidSwitchNames: Array<string>;
}
