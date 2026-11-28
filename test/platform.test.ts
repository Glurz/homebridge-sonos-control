import { afterEach, describe, expect, it, vi } from 'vitest';
import type { PlatformConfig } from 'homebridge';
import { CronJob } from 'cron';
import { SonosEvents } from '@svrooij/sonos/lib/index.js';
import { SonosControlPlatform } from '../src/platform.js';
import {
  asAccessory, asApi, asLog, Characteristic, createApi, createLog, FakeAccessory, FakeSonosDevice, flushPromises, HAPStatus, Service,
} from './fakes.js';

const sonos = vi.hoisted(() => ({
  discovered: [] as unknown[],
  byIp: new Map<string, unknown[]>(),
  managers: [] as Array<{ addDevice: (device: unknown) => void }>,
}));

vi.mock('@svrooij/sonos/lib/index.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@svrooij/sonos/lib/index.js')>();

  class FakeSonosManager {
    private devices: unknown[] = [];
    private readonly newDeviceListeners: Array<(device: unknown) => void> = [];

    constructor() {
      sonos.managers.push(this);
    }

    get Devices() {
      if (this.devices.length === 0) {
        throw new Error('No Devices available!');
      }
      return this.devices;
    }

    addDevice(device: unknown) {
      this.devices.push(device);
      this.newDeviceListeners.forEach(listener => listener(device));
    }

    OnNewDevice = vi.fn((listener: (device: unknown) => void) => {
      this.newDeviceListeners.push(listener);
    });

    InitializeWithDiscovery = vi.fn(async () => {
      this.devices = [...sonos.discovered];
      return true;
    });

    InitializeFromDevice = vi.fn(async (ip: string) => {
      const devices = sonos.byIp.get(ip);
      if (!devices) {
        throw new Error(`No Sonos device at ${ip}`);
      }
      this.devices = [...devices];
      return true;
    });

    CancelSubscription = vi.fn();
  }

  return { ...actual, SonosManager: FakeSonosManager };
});

const createdPlatforms: SonosControlPlatform[] = [];

function createPlatform(config: Record<string, unknown>, cachedAccessories: FakeAccessory[] = []) {
  const api = createApi();
  const log = createLog();
  const platform = new SonosControlPlatform(asLog(log), { platform: 'GlurzSonosControl', ...config } as PlatformConfig, asApi(api));
  createdPlatforms.push(platform);
  cachedAccessories.forEach(accessory => platform.configureAccessory(asAccessory(accessory)));
  api.emit('didFinishLaunching');
  return { platform, api, log };
}

function switchConfig(overrides: Record<string, unknown> = {}) {
  return {
    name: 'Kitchen Bell',
    sonosDeviceNames: ['Kitchen'],
    onlyWhenPlaying: false,
    tracks: [{ trackUri: 'http://server/bell.mp3', nativeNotification: true }],
    ...overrides,
  };
}

const registeredAccessories = (api: ReturnType<typeof createApi>) =>
  api.registerPlatformAccessories.mock.calls.flatMap(([, , accessories]) => accessories as FakeAccessory[]);

afterEach(() => {
  createdPlatforms.splice(0).forEach(platform => platform.shutdown());
  sonos.discovered = [];
  sonos.byIp.clear();
  sonos.managers.splice(0);
});

describe('SonosControlPlatform', () => {
  describe('configuration', () => {
    it('maps switches and tracks and applies defaults', () => {
      const { platform } = createPlatform({ switches: [switchConfig()] });

      expect(platform.parseConfiguration()).toEqual({
        sonosDeviceIp: undefined,
        secondarySonosDeviceIp: undefined,
        invalidSwitchNames: [],
        switches: [{
          name: 'Kitchen Bell',
          sonosDeviceNames: ['Kitchen'],
          onlyWhenPlaying: false,
          cronExpressions: [],
          tracks: [{
            trackUri: 'http://server/bell.mp3',
            isNativeNotification: true,
            volume: undefined,
            seekPosition: undefined,
            stopAfter: undefined,
            repeatContinuously: false,
          }],
        }],
      });
    });

    it('keeps all optional track options', () => {
      const options = { volume: 30, seekPosition: '00:03:27', stopAfter: 2000, repeatContinuously: true };
      const tracks = [{ trackUri: 'spotify:track:1', nativeNotification: false, ...options }];
      const { platform } = createPlatform({ switches: [switchConfig({ tracks })] });

      expect(platform.parseConfiguration().switches[0].tracks[0]).toEqual({
        trackUri: 'spotify:track:1', isNativeNotification: false, ...options,
      });
    });

    it('accepts device IPs', () => {
      sonos.byIp.set('192.168.0.10', []);
      const { platform } = createPlatform({ switches: [], sonosDeviceIp: '192.168.0.10', secondarySonosDeviceIp: '192.168.0.20' });

      expect(platform.parseConfiguration()).toMatchObject({ sonosDeviceIp: '192.168.0.10', secondarySonosDeviceIp: '192.168.0.20' });
    });

    it('migrates the legacy cronExpression and warns about it', () => {
      const { platform, log } = createPlatform({ switches: [switchConfig({ cronExpression: '0 7 * * *' })] });

      expect(platform.parseConfiguration().switches[0].cronExpressions).toEqual(['0 7 * * *']);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('legacy "cronExpression"'));
    });

    it('prefers cronExpressions over the legacy cronExpression', () => {
      const { platform } = createPlatform({ switches: [switchConfig({ cronExpression: '0 7 * * *', cronExpressions: ['0 8 * * *'] })] });

      expect(platform.parseConfiguration().switches[0].cronExpressions).toEqual(['0 8 * * *']);
    });

    it('treats a missing switches list as no switches', () => {
      const { api, log } = createPlatform({});

      expect(api.registerPlatformAccessories).not.toHaveBeenCalled();
      expect(log.error).not.toHaveBeenCalledWith(expect.stringContaining('schema'));
    });

    it('rejects the pre-1.0 config schema', () => {
      const { api, log } = createPlatform({ notificationSwitches: [switchConfig()] });

      expect(log.error).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('Config schema has changed'));
      expect(api.registerPlatformAccessories).not.toHaveBeenCalled();
    });

    it('logs an unexpected error while reading the configuration', () => {
      const { api, log } = createPlatform({ switches: 'not a list' });

      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Could not read the configuration'), expect.any(String));
      expect(api.registerPlatformAccessories).not.toHaveBeenCalled();
    });

    it.each([
      ['volume', { tracks: [{ trackUri: 'x', nativeNotification: true, volume: 101 }] }],
      ['volume', { tracks: [{ trackUri: 'x', nativeNotification: true, volume: -5 }] }],
      ['seekPosition', { tracks: [{ trackUri: 'x', nativeNotification: false, seekPosition: '3:27' }] }],
      ['stopAfter', { tracks: [{ trackUri: 'x', nativeNotification: false, stopAfter: -1 }] }],
    ])('rejects an invalid %s and registers no switches', (field, overrides) => {
      const { api, log } = createPlatform({ switches: [switchConfig(overrides)] });

      expect(log.error).toHaveBeenCalledWith(expect.stringContaining(field), expect.anything());
      expect(api.registerPlatformAccessories).not.toHaveBeenCalled();
    });

    it.each([
      ['sonosDeviceIp', '192.168.0'],
      ['sonosDeviceIp', 'sonos.local'],
      ['secondarySonosDeviceIp', 'abc'],
    ])('rejects an invalid %s (%s)', (field, value) => {
      const { api, log } = createPlatform({ switches: [switchConfig()], [field]: value });

      expect(log.error).toHaveBeenCalledWith(expect.stringContaining(field), value);
      expect(api.registerPlatformAccessories).not.toHaveBeenCalled();
    });
  });

  describe('accessories', () => {
    it('registers a new accessory per configured switch', () => {
      const { api } = createPlatform({ switches: [switchConfig(), switchConfig({ name: 'Office Radio' })] });

      expect(api.registerPlatformAccessories).toHaveBeenCalledWith('homebridge-sonos-control', 'GlurzSonosControl', expect.any(Array));
      expect(registeredAccessories(api).map(accessory => accessory.UUID)).toEqual(['uuid:Kitchen Bell', 'uuid:Office Radio']);
    });

    it('restores a cached accessory instead of registering it again', () => {
      const cached = new FakeAccessory('Kitchen Bell', 'uuid:Kitchen Bell');
      const { api } = createPlatform({ switches: [switchConfig()] }, [cached]);

      expect(api.registerPlatformAccessories).not.toHaveBeenCalled();
      expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled();
      expect(cached.on.setHandler).toBeDefined();
    });

    it('unregisters cached accessories that are no longer configured', () => {
      const stale = new FakeAccessory('Old Switch', 'uuid:Old Switch');
      const { api } = createPlatform({ switches: [switchConfig()] }, [stale]);

      expect(api.unregisterPlatformAccessories).toHaveBeenCalledWith('homebridge-sonos-control', 'GlurzSonosControl', [stale]);
    });

    it('derives the accessory UUID from the switch name, so renaming creates a new accessory', () => {
      const cached = new FakeAccessory('Kitchen Bell', 'uuid:Kitchen Bell');
      const { api } = createPlatform({ switches: [switchConfig({ name: 'Kitchen Chime' })] }, [cached]);

      expect(registeredAccessories(api).map(accessory => accessory.UUID)).toEqual(['uuid:Kitchen Chime']);
      expect(api.unregisterPlatformAccessories).toHaveBeenCalledWith('homebridge-sonos-control', 'GlurzSonosControl', [cached]);
    });
  });

  describe('device discovery', () => {
    it('includes group members but skips the second speaker of a stereo pair', async () => {
      const livingRoom = new FakeSonosDevice('Living Room');
      const stereoPartner = new FakeSonosDevice('Living Room').joinGroupOf(livingRoom);
      const kitchen = new FakeSonosDevice('Kitchen').joinGroupOf(livingRoom);
      sonos.discovered = [livingRoom, stereoPartner, kitchen];

      const { platform } = createPlatform({ switches: [] });
      await flushPromises();

      expect(platform.playableSonosDevices).toEqual([livingRoom, kitchen]);
    });

    it('picks up devices that appear after the start', async () => {
      const kitchen = new FakeSonosDevice('Kitchen');
      const office = new FakeSonosDevice('Office');
      sonos.discovered = [kitchen];

      const { platform, log } = createPlatform({ switches: [] });
      await flushPromises();
      sonos.managers.at(-1)!.addDevice(office);

      expect(platform.playableSonosDevices).toEqual([kitchen, office]);
      expect(log.info).toHaveBeenCalledWith(expect.stringContaining('Found device'), 'Office', 'Office', true);
    });

    it('reflects group changes after the start', async () => {
      const livingRoom = new FakeSonosDevice('Living Room');
      const kitchen = new FakeSonosDevice('Kitchen');
      sonos.discovered = [livingRoom, kitchen];

      const { platform } = createPlatform({ switches: [] });
      await flushPromises();
      kitchen.joinGroupOf(livingRoom);
      const stereoPartner = new FakeSonosDevice('Living Room').joinGroupOf(livingRoom);
      sonos.managers.at(-1)!.addDevice(stereoPartner);

      expect(platform.playableSonosDevices).toEqual([livingRoom, kitchen]);
    });

    it('logs transport state and track metadata of every device once', async () => {
      const kitchen = new FakeSonosDevice('Kitchen');
      sonos.discovered = [kitchen];

      const { log } = createPlatform({ switches: [] });
      await flushPromises();
      sonos.managers.at(-1)!.addDevice(kitchen);
      kitchen.Events.emit(SonosEvents.CurrentTrackMetadata, { Title: 'Song' });

      expect(kitchen.Events.listenerCount(SonosEvents.CurrentTransportState)).toBe(1);
      expect(log.debug).toHaveBeenCalledWith(expect.stringContaining('Current track metadata'), 'Kitchen', '{"Title":"Song"}');
    });

    it('discovers S2 devices by IP and S1 devices by the secondary IP', async () => {
      const s2 = new FakeSonosDevice('Living Room');
      const s1 = new FakeSonosDevice('Bedroom');
      sonos.byIp.set('192.168.0.10', [s2]);
      sonos.byIp.set('192.168.0.20', [s1]);

      const { platform } = createPlatform({ switches: [], sonosDeviceIp: '192.168.0.10', secondarySonosDeviceIp: '192.168.0.20' });
      await flushPromises();

      expect(platform.playableSonosDevices).toEqual([s2, s1]);
    });

    it('keeps the primary devices when the secondary discovery fails', async () => {
      const s2 = new FakeSonosDevice('Living Room');
      sonos.byIp.set('192.168.0.10', [s2]);

      const { platform, log } = createPlatform({ switches: [], sonosDeviceIp: '192.168.0.10', secondarySonosDeviceIp: '192.168.0.20' });
      await flushPromises();

      expect(platform.playableSonosDevices).toEqual([s2]);
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('S1 devices'), expect.any(Error));
    });

    it('logs an error when no device was found', async () => {
      const { platform, log } = createPlatform({ switches: [] });
      await flushPromises();

      expect(platform.playableSonosDevices).toEqual([]);
      expect(log.warn).toHaveBeenCalledWith('No Sonos devices found.');
      expect(log.error).toHaveBeenCalledWith('Failed to discover Sonos devices.');
    });

    it('logs an error when the device IP is unreachable', async () => {
      const { log } = createPlatform({ switches: [], sonosDeviceIp: '192.168.0.99' });
      await flushPromises();

      expect(log.error).toHaveBeenCalledWith('Error while discovering devices: ', expect.any(Error));
    });

    it('cancels the Sonos event subscriptions on shutdown', async () => {
      const { platform, api } = createPlatform({ switches: [] });
      const managers = platform as unknown as { sonosManager: { CancelSubscription: ReturnType<typeof vi.fn> } };

      api.emit('shutdown');

      expect(managers.sonosManager.CancelSubscription).toHaveBeenCalled();
    });
  });

  describe('cron', () => {
    it('turns the switch on when a cron expression fires', async () => {
      const kitchen = new FakeSonosDevice('Kitchen');
      sonos.discovered = [kitchen];
      const cronFrom = vi.spyOn(CronJob, 'from');

      createPlatform({ switches: [switchConfig({ cronExpressions: ['0 7 * * *'] })] });
      await flushPromises();

      const params = cronFrom.mock.calls[0][0];
      expect(params.cronTime).toBe('0 7 * * *');
      (params.onTick as () => void)();
      await flushPromises();

      expect(kitchen.PlayNotificationAudioClip).toHaveBeenCalledOnce();
    });

    it('creates one job per cron expression and stops them on shutdown', () => {
      const cronFrom = vi.spyOn(CronJob, 'from');

      const { api } = createPlatform({ switches: [switchConfig({ cronExpressions: ['0 7 * * *', '0 19 * * *'] })] });
      const jobs = cronFrom.mock.results.map(result => result.value as CronJob);
      expect(jobs).toHaveLength(2);
      expect(jobs.every(job => job.isActive)).toBe(true);

      api.emit('shutdown');

      expect(jobs.some(job => job.isActive)).toBe(false);
    });

    it('logs an invalid cron expression and keeps the switch', () => {
      const { api, log } = createPlatform({ switches: [switchConfig({ cronExpressions: ['every morning'] })] });

      expect(log.error).toHaveBeenCalledWith('Failed to parse cronExpression: %s', 'every morning');
      expect(registeredAccessories(api)).toHaveLength(1);
    });
  });

  describe('invalid switches', () => {
    it.each([
      ['no tracks configured', { tracks: undefined }],
      ['no tracks configured', { tracks: [] }],
      ['no Sonos device configured', { sonosDeviceNames: undefined }],
      ['no Sonos device configured', { sonosDeviceNames: [] }],
      ['a track has no trackUri', { tracks: [{ nativeNotification: false }] }],
    ])('skips only the switch with %s', (problem, overrides) => {
      const { api, log } = createPlatform({
        switches: [switchConfig({ name: 'Broken', ...overrides }), switchConfig()],
      });

      expect(log.error).toHaveBeenCalledWith('Switch "%s" is skipped: %s.', 'Broken', problem);
      expect(registeredAccessories(api).map(accessory => accessory.UUID)).toEqual(['uuid:Kitchen Bell']);
    });

    it('skips a switch without a name', () => {
      const { api, log } = createPlatform({ switches: [switchConfig({ name: '' }), switchConfig()] });

      expect(log.error).toHaveBeenCalledWith('A switch without a name is skipped.');
      expect(registeredAccessories(api).map(accessory => accessory.UUID)).toEqual(['uuid:Kitchen Bell']);
    });

    it('keeps the HomeKit accessory of a skipped switch and reports "No Response"', async () => {
      const cached = new FakeAccessory('Broken', 'uuid:Broken');
      cached.addService(Service.Switch);
      const { api } = createPlatform({ switches: [switchConfig({ name: 'Broken', tracks: [] })] }, [cached]);

      expect(api.unregisterPlatformAccessories).not.toHaveBeenCalled();
      const on = cached.getService(Service.Switch)!.getCharacteristic(Characteristic.On);
      const notResponding = expect.objectContaining({ hapStatus: HAPStatus.SERVICE_COMMUNICATION_FAILURE });
      expect(() => on.getHandler!()).toThrow(notResponding);
      await expect(on.handleSet(true)).rejects.toThrow(notResponding);
    });

    it('does not register two accessories with the same UUID for duplicate switch names', () => {
      const { api } = createPlatform({ switches: [switchConfig(), switchConfig()] });

      const uuids = registeredAccessories(api).map(accessory => accessory.UUID);
      expect(new Set(uuids).size).toBe(uuids.length);
    });

    it('keeps the first of two switches with the same name and skips the second', () => {
      const { platform, log } = createPlatform({
        switches: [switchConfig(), switchConfig({ sonosDeviceNames: ['Office'] })],
      });

      expect(platform.parseConfiguration().switches.map(configured => configured.sonosDeviceNames)).toEqual([['Kitchen']]);
      expect(log.error).toHaveBeenCalledWith('Switch "%s" is skipped: %s.', 'Kitchen Bell', 'another switch has the same name');
    });

    it('treats names differing in case as different switches', () => {
      const { api } = createPlatform({ switches: [switchConfig(), switchConfig({ name: 'kitchen bell' })] });

      expect(registeredAccessories(api)).toHaveLength(2);
    });
  });
});
