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

// Transport state events are never emitted automatically, so each test controls their order.
export class FakeSonosDevice {
  readonly Events = new EventEmitter();
  readonly Uuid: string;
  GroupName: string;
  coordinator?: FakeSonosDevice;

  transportState = 'PLAYING';
  currentUri = 'x-sonos-spotify:users-own-music';
  volume = 25;
  repeat = 'Off';

  constructor(public readonly Name: string) {
    this.Uuid = `RINCON_${Name}`;
    this.GroupName = Name;
  }

  get IsCoordinator() {
    return this.coordinator === undefined;
  }

  get Coordinator(): FakeSonosDevice {
    return this.coordinator ?? this;
  }

  joinGroupOf(coordinator: FakeSonosDevice) {
    this.coordinator = coordinator;
    this.GroupName = coordinator.GroupName;
    this.currentUri = `x-rincon:${coordinator.Uuid}`;
    return this;
  }

  readonly AVTransportService = {
    GetMediaInfo: vi.fn(async () => ({ CurrentURI: this.currentUri })),
    GetTransportInfo: vi.fn(async () => ({ CurrentTransportState: this.transportState })),
    Play: vi.fn(async (_input: unknown) => true),
    Stop: vi.fn(async (_input: unknown) => true),
    Seek: vi.fn(async (_input: unknown) => true),
  };

  readonly GetState = vi.fn(async () => ({
    volume: this.volume,
    transportState: this.transportState,
    mediaInfo: { CurrentURI: this.currentUri },
  }));

  readonly GetRepeat = vi.fn(async () => this.repeat);
  // Like Sonos: a group member that gets its own URI leaves the group.
  readonly SetAVTransportURI = vi.fn(async (uri: string) => {
    this.currentUri = uri;
    this.coordinator = undefined;
    this.GroupName = this.Name;
    return true;
  });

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
    this.repeat = repeat;
    return true;
  });

  readonly RestoreState = vi.fn(async (_state: unknown, _timeout?: number) => true);
  readonly PlayNotificationAudioClip = vi.fn(async (_options: unknown) => true);

  emitTransportState(state: string) {
    this.transportState = state;
    this.Events.emit(SonosEvents.CurrentTransportState, state);
  }
}

const nextTick = () => new Promise<void>(resolve => setImmediate(resolve));
export const flushPromises = async () => {
  await nextTick();
  await nextTick();
};
