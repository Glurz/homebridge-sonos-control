import {SonosDevice} from '@svrooij/sonos/lib/index.js';
import {PreviousDeviceState} from './PreviousDeviceState.js';

export interface SpeakerPlayback {
  owner: object;
  device: SonosDevice;
  previousState: Promise<PreviousDeviceState>;
  pluginTrackUri?: string;
  end(): void;
  resetSwitch(): void;
}
