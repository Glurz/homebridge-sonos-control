import {SonosState} from '@svrooij/sonos/lib/models/sonos-state.js';
import {PlayMode} from '@svrooij/sonos/lib/models/index.js';

export interface PreviousDeviceState {
  sonosState: SonosState;
  playMode: PlayMode;
  // The speaker was coordinator of a group and handed it over to this member (UUID) before playing.
  groupHandedOverTo?: string;
}
