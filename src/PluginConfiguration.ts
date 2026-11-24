import {SonosSwitch} from './SonosSwitch.js';

export interface PluginConfiguration {
  sonosDeviceIp: string | undefined;
  secondarySonosDeviceIp: string | undefined;
  switches: Array<SonosSwitch>;
}
