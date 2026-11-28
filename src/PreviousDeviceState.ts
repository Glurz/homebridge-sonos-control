import {SonosState} from '@svrooij/sonos/lib/models/sonos-state.js';
import {PlayMode} from '@svrooij/sonos/lib/models/index.js';

export interface PreviousDeviceState {
  sonosState: SonosState;
  playMode: PlayMode;
}
