import { EventEmitter } from 'node:events';
import { vi } from 'vitest';
import type { API, Logging, PlatformAccessory } from 'homebridge';
import { SonosEvents } from '@svrooij/sonos/lib/index.js';

export const Service = {
  AccessoryInformation: 'AccessoryInformation',
  Switch: 'Switch',
} as const;

export const Characteristic = {
  Manufacturer: 'Manufacturer',
  Model: 'Model',
  SerialNumber: 'SerialNumber',
  Name: 'Name',
  On: 'On',
} as const;

type SetHandler = (value: unknown) => unknown;

export class FakeCharacteristic {
  value: unknown = false;
  setHandler?: SetHandler;
  getHandler?: () => unknown;

  onSet(handler: SetHandler) {
    this.setHandler = handler;
    return this;
  }

  onGet(handler: () => unknown) {
    this.getHandler = handler;
    return this;
  }

  updateValue(value: unknown) {
    this.value = value;
    return this;
  }

  // Like HAP-NodeJS: the value is only stored after the handler succeeded.
  async handleSet(value: unknown) {
    await this.setHandler!(value);
    this.value = value;
  }
}

export class FakeService {
  private readonly characteristics = new Map<string, FakeCharacteristic>();

  getCharacteristic(type: string) {
    let characteristic = this.characteristics.get(type);
    if (!characteristic) {
      characteristic = new FakeCharacteristic();
      this.characteristics.set(type, characteristic);
    }
    return characteristic;
  }

  setCharacteristic(type: string, value: unknown) {
    this.getCharacteristic(type).updateValue(value);
    return this;
  }
}

export class FakeAccessory {
  readonly context: Record<string, unknown> = {};
  private readonly services = new Map<string, FakeService>([[Service.AccessoryInformation, new FakeService()]]);

  constructor(
    public readonly displayName: string,
    public readonly UUID: string,
  ) {}

  getService(type: string) {
    return this.services.get(type);
  }

  addService(type: string) {
    const service = new FakeService();
    this.services.set(type, service);
    return service;
  }

  get on() {
    return this.getService(Service.Switch)!.getCharacteristic(Characteristic.On);
  }
}

export function createLog() {
  return Object.assign(vi.fn(), {
    prefix: 'test',
    info: vi.fn(),
    success: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    log: vi.fn(),
  });
}

export type FakeLog = ReturnType<typeof createLog>;

export class HapStatusError extends Error {
  constructor(public readonly hapStatus: number) {
    super(`HAP status ${hapStatus}`);
  }
}

export const HAPStatus = { SERVICE_COMMUNICATION_FAILURE: -70402 } as const;

export function createApi() {
  return Object.assign(new EventEmitter(), {
    hap: {
      Service,
      Characteristic,
      uuid: { generate: (name: string) => `uuid:${name}` },
      HapStatusError,
      HAPStatus,
    },
    platformAccessory: FakeAccessory,
    registerPlatformAccessories: vi.fn(),
    unregisterPlatformAccessories: vi.fn(),
  });
}

export type FakeApi = ReturnType<typeof createApi>;

export const asApi = (api: FakeApi) => api as unknown as API;
export const asLog = (log: FakeLog) => log as unknown as Logging;
export const asAccessory = (accessory: FakeAccessory) => accessory as unknown as PlatformAccessory;

// All fake speakers, for the zone group topology every speaker reports.
const household = new Set<FakeSonosDevice>();
export const resetHousehold = () => household.clear();

function zoneGroupState() {
  const devices = [...household];
  const groups = devices.filter(device => device.IsCoordinator).map(coordinator => {
    const members = [coordinator, ...devices.filter(device => device.coordinator === coordinator)]
      .map(member => `<ZoneGroupMember UUID="${member.Uuid}" ZoneName="${member.Name.replace(/&/g, '&amp;')}"/>`);
    return `<ZoneGroup Coordinator="${coordinator.Uuid}" ID="${coordinator.Uuid}:1">${members.join('')}</ZoneGroup>`;
  });
  return `<ZoneGroupState><ZoneGroups>${groups.join('')}</ZoneGroups><VanishedDevices></VanishedDevices></ZoneGroupState>`;
}

// Transport state events are never emitted automatically, so each test controls their order.
export class FakeSonosDevice {
  readonly Events = new EventEmitter();
  readonly Uuid: string;
  GroupName: string;
  coordinator?: FakeSonosDevice;

  transportState = 'PLAYING';
  currentUri = 'x-sonos-spotify:users-own-music';
  volume = 25;
  playMode = 'NORMAL';
  queue: string[] = [];
  queuePosition = 1;
  relTime = '0:01:00';

  constructor(public readonly Name: string) {
    this.Uuid = `RINCON_${Name}`;
    this.GroupName = Name;
    household.add(this);
  }

  get IsCoordinator() {
    return this.coordinator === undefined;
  }

  get Coordinator(): FakeSonosDevice {
    return this.coordinator ?? this;
  }

  get queueUri() {
    return `x-rincon-queue:${this.Uuid}#0`;
  }

  joinGroupOf(coordinator: FakeSonosDevice) {
    this.coordinator = coordinator;
    this.GroupName = coordinator.GroupName;
    this.currentUri = `x-rincon:${coordinator.Uuid}`;
    return this;
  }

  // Like Sonos: a group member that gets its own URI leaves the group; "x-rincon:<coordinator>" joins a group.
  private setUri(uri: string) {
    const coordinator = [...household].find(device => uri === `x-rincon:${device.Uuid}`);
    if (coordinator) {
      this.joinGroupOf(coordinator);
      return true;
    }
    this.currentUri = uri;
    this.coordinator = undefined;
    this.GroupName = this.Name;
    return true;
  }

  readonly AVTransportService = {
    GetMediaInfo: vi.fn(async () => ({ CurrentURI: this.currentUri })),
    GetTransportInfo: vi.fn(async () => ({ CurrentTransportState: this.transportState })),
    GetPositionInfo: vi.fn(async () => this.positionInfo()),
    GetTransportSettings: vi.fn(async (_input?: unknown) => ({ PlayMode: this.playMode })),
    SetPlayMode: vi.fn(async (input: { NewPlayMode: string }) => {
      const wasShuffled = this.isShuffled;
      this.playMode = input.NewPlayMode;
      if (wasShuffled !== this.isShuffled) {
        this.reorderQueue();
      }
      return true;
    }),
    SetAVTransportURI: vi.fn(async (input: { CurrentURI: string }) => this.setUri(input.CurrentURI)),
    AddURIToQueue: vi.fn(async (input: { EnqueuedURI: string }) => {
      if (this.isShuffled) {
        // Lands at the end of the unshuffled order, i.e. first in the reversed one.
        this.queue.unshift(input.EnqueuedURI);
        this.queuePosition++;
        return { FirstTrackNumberEnqueued: 1, NumTracksAdded: 1, NewQueueLength: this.queue.length };
      }
      this.queue.push(input.EnqueuedURI);
      return { FirstTrackNumberEnqueued: this.queue.length, NumTracksAdded: 1, NewQueueLength: this.queue.length };
    }),
    RemoveTrackFromQueue: vi.fn(async (input: { ObjectID: string }) => {
      this.queue.splice(Number(input.ObjectID.split('/')[1]) - 1, 1);
      return true;
    }),
    Play: vi.fn(async (_input: unknown) => true),
    Pause: vi.fn(async (_input: unknown) => {
      this.transportState = 'PAUSED_PLAYBACK';
      return true;
    }),
    Stop: vi.fn(async (_input: unknown) => {
      this.rewindQueue();
      return true;
    }),
    // Like Sonos: the new coordinator takes over the group's source and playback.
    DelegateGroupCoordinationTo: vi.fn(async (input: { NewCoordinator: string, RejoinGroup: boolean }) => {
      const members = [...household].filter(device => device.coordinator === this);
      const successor = members.find(member => member.Uuid === input.NewCoordinator);
      if (!successor) {
        throw new Error('not a member of the group');
      }
      successor.setUri(this.currentUri === this.queueUri ? successor.queueUri : this.currentUri);
      successor.queue = [...this.queue];
      successor.queuePosition = this.queuePosition;
      successor.transportState = this.transportState;
      members.filter(member => member !== successor).forEach(member => member.joinGroupOf(successor));
      if (input.RejoinGroup) {
        this.joinGroupOf(successor);
      } else {
        this.transportState = 'STOPPED';
      }
      return true;
    }),
    Seek: vi.fn(async (input: { Unit: string, Target: string }) => {
      if (input.Unit === 'TRACK_NR') {
        this.queuePosition = Number(input.Target);
        this.relTime = '0:00:00';
      }
      return true;
    }),
  };

  readonly ZoneGroupTopologyService = {
    GetZoneGroupState: vi.fn(async () => ({ ZoneGroupState: zoneGroupState() })),
  };

  readonly ContentDirectoryService = {
    BrowseParsed: vi.fn(async (input: { StartingIndex: number, RequestedCount: number }) => ({
      Result: this.queue.slice(input.StartingIndex, input.StartingIndex + input.RequestedCount).map(TrackUri => ({ TrackUri })),
    })),
  };

  readonly GetState = vi.fn(async () => ({
    volume: this.volume,
    transportState: this.transportState,
    mediaInfo: { CurrentURI: this.currentUri },
    positionInfo: this.positionInfo(),
  }));

  get isShuffled() {
    return this.playMode.startsWith('SHUFFLE');
  }

  // Track numbers and the queue order follow the current play order, like Sonos.
  // The fake "shuffles" by reversing; turning shuffle on additionally moves the first track to the end,
  // so the reshuffled order differs from the one before.
  private reorderQueue() {
    const current = this.queue[this.queuePosition - 1];
    this.queue.reverse();
    if (this.isShuffled && this.queue.length > 1) {
      this.queue.push(this.queue.shift()!);
    }
    this.queuePosition = Math.max(1, this.queue.indexOf(current) + 1);
  }

  private positionInfo() {
    return this.currentUri === this.queueUri
      ? { Track: this.queuePosition, TrackURI: this.queue[this.queuePosition - 1] ?? '', RelTime: this.relTime }
      : { Track: 1, TrackURI: this.currentUri, RelTime: this.relTime };
  }

  // Like Sonos: when queue playback stops, it jumps back to the start of the first track.
  private rewindQueue() {
    if (this.currentUri === this.queueUri) {
      this.queuePosition = 1;
      this.relTime = '0:00:00';
    }
  }

  // The last track of the queue has played to its end.
  finishQueue() {
    this.rewindQueue();
    this.emitTransportState('STOPPED');
    this.emitTrackUri(this.queue[0] ?? '');
  }

  readonly SetAVTransportURI = vi.fn(async (uri: string) => this.setUri(uri));

  // The library sends these to the group coordinator; the plugin must not use them.
  readonly Play = vi.fn(async () => {
    throw new Error('device.Play() targets the group coordinator');
  });

  readonly Stop = vi.fn(async () => {
    throw new Error('device.Stop() targets the group coordinator');
  });

  readonly SeekPosition = vi.fn(async (_position: string) => {
    throw new Error('device.SeekPosition() targets the group coordinator');
  });

  readonly SetVolume = vi.fn(async (volume: number) => {
    this.volume = volume;
    return true;
  });

  readonly SetRepeat = vi.fn(async (repeat: string) => {
    this.playMode = repeat === 'RepeatOne' ? 'REPEAT_ONE' : 'NORMAL';
    return true;
  });

  readonly RestoreState = vi.fn(async (_state: unknown, _timeout?: number) => true);
  readonly PlayNotificationAudioClip = vi.fn(async (_options: unknown) => true);

  emitTransportState(state: string) {
    this.transportState = state;
    this.Events.emit(SonosEvents.CurrentTransportState, state);
  }

  // Sonos reports the transport state before the track URI of the same change.
  emitTrackUri(uri: string) {
    this.Events.emit(SonosEvents.CurrentTrackUri, uri);
  }
}

const nextTick = () => new Promise<void>(resolve => setImmediate(resolve));
export const flushPromises = async () => {
  await nextTick();
  await nextTick();
};
