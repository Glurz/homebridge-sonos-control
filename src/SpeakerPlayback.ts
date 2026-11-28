import {SonosDevice} from '@svrooij/sonos/lib/index.js';
import {PreviousDeviceState} from './PreviousDeviceState.js';

export interface SpeakerPlayback {
  owner: object;
  device: SonosDevice;
  previousState: Promise<PreviousDeviceState>;
  // Direct playback: the transport URI as reported by the speaker once playing.
  pluginTrackUri?: string;
  // Queue playback: the appended track and its position in the queue.
  queuedTrack?: { uri: string; position: number };
  changedPlayMode?: boolean;
  stoppedOwnTrack?: boolean;
  end(): void;
  resetSwitch(): void;
}
