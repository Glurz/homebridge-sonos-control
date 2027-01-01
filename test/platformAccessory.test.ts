import { afterEach, describe, expect, it, vi } from 'vitest';
import { SonosControlPlatformAccessory } from '../src/platformAccessory.js';
import type { SonosControlPlatform } from '../src/platform.js';
import type { SonosSwitch } from '../src/SonosSwitch.js';
import type { SonosSwitchTrack } from '../src/SonosSwitchTrack.js';
import {
  asAccessory, Characteristic, createApi, createLog, FakeAccessory, FakeSonosDevice, flushPromises, HAPStatus, HapStatusError,
  resetHousehold, Service,
} from './fakes.js';

// Radio streams are played directly; single tracks via the queue (see 'queue').
const PLUGIN_TRACK = 'x-rincon-mp3radio://http://example.com/plugin-stream';
const QUEUE_TRACK = 'spotify:track:plugin-track';

function track(overrides: Partial<SonosSwitchTrack> = {}): SonosSwitchTrack {
  return { trackUri: PLUGIN_TRACK, isNativeNotification: false, repeatContinuously: false, ...overrides };
}

function setup(
  switchOverrides: Partial<SonosSwitch> = {},
  devices = [new FakeSonosDevice('Kitchen')],
  AccessoryClass = SonosControlPlatformAccessory,
) {
  const log = createLog();
  const platform = {
    Service,
    Characteristic,
    log,
    api: createApi(),
    speakerPlaybacks: new Map(),
    get playableSonosDevices() {
      return [...devices];
    },
  };

  const addSwitch = (overrides: Partial<SonosSwitch> = {}) => {
    const sonosSwitch: SonosSwitch = {
      name: 'Test Switch',
      sonosDeviceNames: ['Kitchen'],
      onlyWhenPlaying: false,
      cronExpressions: [],
      tracks: [track()],
      ...overrides,
    };
    const accessory = new FakeAccessory(sonosSwitch.name, `uuid:${sonosSwitch.name}`);
    const platformAccessory = new AccessoryClass(
      platform as unknown as SonosControlPlatform, asAccessory(accessory), sonosSwitch);
    const on = accessory.on;
    const toggle = async (value: boolean) => {
      await on.handleSet(value);
      await flushPromises();
    };
    return { on, platformAccessory, turnOn: () => toggle(true), turnOff: () => toggle(false) };
  };

  return { log, device: devices[0], addSwitch, ...addSwitch(switchOverrides) };
}

const savedState = (device: FakeSonosDevice) => device.GetState.mock.results[0].value;

// Timer callbacks query the speaker before acting, so let those promises settle.
const advance = async (ms: number) => {
  vi.advanceTimersByTime(ms);
  await flushPromises();
};

afterEach(() => {
  vi.useRealTimers();
  resetHousehold();
});

describe('SonosControlPlatformAccessory', () => {
  it('registers a switch service with the configured name', () => {
    const { on, platformAccessory } = setup();

    expect(on.setHandler).toBeDefined();
    expect(platformAccessory).toBeInstanceOf(SonosControlPlatformAccessory);
  });

  it('reports the switch state on get', async () => {
    const { on, turnOn } = setup({ tracks: [track({ isNativeNotification: true })] });
    expect(await on.getHandler!()).toBe(false);

    await turnOn();

    expect(await on.getHandler!()).toBe(false); // reset after the notification
  });

  describe('native notification', () => {
    it('plays the notification and resets the switch afterwards', async () => {
      const { device, on, turnOn } = setup({ onlyWhenPlaying: true, tracks: [track({ isNativeNotification: true, volume: 30 })] });

      await turnOn();

      expect(device.PlayNotificationAudioClip).toHaveBeenCalledWith({ trackUri: PLUGIN_TRACK, onlyWhenPlaying: true, volume: 30 });
      expect(device.SetAVTransportURI).not.toHaveBeenCalled();
      expect(on.value).toBe(false);
    });

    it('logs an error and resets the switch when the notification fails', async () => {
      const { device, log, on, turnOn } = setup({ tracks: [track({ isNativeNotification: true })] });
      device.PlayNotificationAudioClip.mockRejectedValueOnce(new Error('unreachable'));

      await turnOn();

      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Error while playing notification'), 'Kitchen', expect.any(Error));
      expect(on.value).toBe(false);
    });
  });

  describe('track', () => {
    it('saves the device state, then sets uri, seek position, volume and repeat before playing', async () => {
      const { device, turnOn } = setup({ tracks: [track({ seekPosition: '00:01:00', volume: 40, repeatContinuously: true })] });

      await turnOn();

      expect(device.GetState).toHaveBeenCalledOnce();
      expect(device.AVTransportService.GetTransportSettings).toHaveBeenCalledOnce();
      expect(device.SetAVTransportURI).toHaveBeenCalledWith(PLUGIN_TRACK);
      expect(device.AVTransportService.Seek).toHaveBeenCalledWith({ InstanceID: 0, Unit: 'REL_TIME', Target: '00:01:00' });
      expect(device.SetVolume).toHaveBeenCalledWith(40);
      expect(device.SetRepeat).toHaveBeenCalledWith('RepeatOne');
      expect(device.AVTransportService.Play).toHaveBeenCalledOnce();

      const order = (fn: { mock: { invocationCallOrder: number[] } }) => fn.mock.invocationCallOrder[0];
      expect(order(device.GetState)).toBeLessThan(order(device.SetAVTransportURI));
      expect(order(device.SetAVTransportURI)).toBeLessThan(order(device.AVTransportService.Seek));
      expect(order(device.SetRepeat)).toBeLessThan(order(device.AVTransportService.Play));
    });

    it('does not touch seek position, volume and repeat when not configured', async () => {
      const { device, turnOn } = setup();

      await turnOn();

      expect(device.AVTransportService.Seek).not.toHaveBeenCalled();
      expect(device.SetVolume).not.toHaveBeenCalled();
      expect(device.SetRepeat).not.toHaveBeenCalled();
    });

    it('restores the previous state and repeat mode when the track has stopped', async () => {
      const { device, on, turnOn } = setup({ tracks: [track({ repeatContinuously: true })] });
      device.playMode = 'REPEAT_ALL';

      await turnOn();
      device.emitTransportState('PLAYING');
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(device.RestoreState).toHaveBeenCalledWith(await savedState(device), 60);
      expect(device.AVTransportService.SetPlayMode).toHaveBeenLastCalledWith({ InstanceID: 0, NewPlayMode: 'REPEAT_ALL' });
      expect(on.value).toBe(false);
    });

    it('restores the state only once even if more STOPPED events follow', async () => {
      const { device, turnOn } = setup();

      await turnOn();
      device.emitTransportState('PLAYING');
      device.emitTransportState('STOPPED');
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(device.RestoreState).toHaveBeenCalledOnce();
    });

    it('only restores the volume when the user selected something else in the meantime', async () => {
      const { device, turnOn } = setup({ tracks: [track({ volume: 40 })] });

      await turnOn();
      device.emitTransportState('PLAYING');
      device.currentUri = 'spotify:track:users-choice';
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(device.RestoreState).not.toHaveBeenCalled();
      expect(device.SetVolume).toHaveBeenLastCalledWith(25);
    });

    it('stops playback after stopAfter milliseconds', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { device, turnOn } = setup({ tracks: [track({ stopAfter: 2000 })] });

      await turnOn();
      device.emitTransportState('TRANSITIONING');
      await advance(5000);
      expect(device.AVTransportService.Stop).not.toHaveBeenCalled(); // the timer only starts once Sonos reports PLAYING
      device.emitTransportState('PLAYING');

      await advance(1999);
      expect(device.AVTransportService.Stop).not.toHaveBeenCalled();
      await advance(1);
      expect(device.AVTransportService.Stop).toHaveBeenCalledOnce();
    });

    it('cancels the stopAfter timer when the track stopped earlier', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { device, turnOn } = setup({ tracks: [track({ stopAfter: 2000 })] });

      await turnOn();
      device.emitTransportState('PLAYING');
      device.emitTransportState('STOPPED');
      await flushPromises();
      await advance(5000);

      expect(device.AVTransportService.Stop).not.toHaveBeenCalled();
    });

    it('does not play when onlyWhenPlaying is set and the device is idle', async () => {
      const { device, on, turnOn } = setup({ onlyWhenPlaying: true });
      device.transportState = 'STOPPED';

      await turnOn();

      expect(device.SetAVTransportURI).not.toHaveBeenCalled();
      expect(on.value).toBe(false);
    });

    it('plays when onlyWhenPlaying is set and the device is playing', async () => {
      const { device, turnOn } = setup({ onlyWhenPlaying: true });

      await turnOn();

      expect(device.AVTransportService.Play).toHaveBeenCalledOnce();
    });

  });

  describe('error handling', () => {
    it.each([
      ['GetTransportInfo', (device: FakeSonosDevice) => device.AVTransportService.GetTransportInfo],
      ['GetState', (device: FakeSonosDevice) => device.GetState],
      ['GetTransportSettings', (device: FakeSonosDevice) => device.AVTransportService.GetTransportSettings],
      ['SetAVTransportURI', (device: FakeSonosDevice) => device.SetAVTransportURI],
      ['Seek', (device: FakeSonosDevice) => device.AVTransportService.Seek],
      ['SetVolume', (device: FakeSonosDevice) => device.SetVolume],
      ['SetRepeat', (device: FakeSonosDevice) => device.SetRepeat],
      ['Play', (device: FakeSonosDevice) => device.AVTransportService.Play],
    ])('logs an error and resets the switch when %s fails', async (_name, call) => {
      const { device, log, on, turnOn } = setup({
        onlyWhenPlaying: true,
        tracks: [track({ seekPosition: '00:01:00', volume: 40, repeatContinuously: true })],
      });
      (call(device) as { mockRejectedValueOnce: (error: Error) => void }).mockRejectedValueOnce(new Error('unreachable'));

      await turnOn();

      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Error while playing track'), 'Kitchen', expect.any(Error));
      expect(on.value).toBe(false);
    });

    it('does not stop music the user starts later when playback had failed', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { device, turnOn } = setup({ tracks: [track({ stopAfter: 2000 })] });
      device.AVTransportService.Play.mockRejectedValueOnce(new Error('play failed'));

      await turnOn();
      device.currentUri = 'spotify:track:users-choice';
      device.emitTransportState('PLAYING');
      await advance(2000);

      expect(device.AVTransportService.Stop).not.toHaveBeenCalled();
    });

    it('keeps the track and stopAfter when the playing track cannot be determined', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { device, log, on, turnOn } = setup({ tracks: [track({ stopAfter: 2000 })] });
      device.AVTransportService.GetMediaInfo.mockRejectedValueOnce(new Error('timeout'));

      await turnOn();
      device.emitTransportState('PLAYING');
      await advance(2000);

      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Could not determine'), 'Kitchen', expect.any(Error));
      expect(on.value).toBe(false);
      expect(device.AVTransportService.Stop).toHaveBeenCalledOnce();
    });

    it('logs an error when the media info cannot be read on restore', async () => {
      const { device, log, on, turnOn } = setup();

      await turnOn();
      device.AVTransportService.GetMediaInfo.mockRejectedValueOnce(new Error('timeout'));
      device.emitTransportState('PLAYING');
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Restore failed'), 'Kitchen', expect.any(Error));
      expect(on.value).toBe(false);
    });

    it('still restores the repeat mode when restoring the state fails', async () => {
      const { device, log, turnOn } = setup({ tracks: [track({ repeatContinuously: true })] });
      device.playMode = 'REPEAT_ALL';
      device.RestoreState.mockRejectedValueOnce(new Error('restore failed'));

      await turnOn();
      device.emitTransportState('PLAYING');
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Restore failed'), 'Kitchen', expect.any(Error));
      expect(device.AVTransportService.SetPlayMode).toHaveBeenLastCalledWith({ InstanceID: 0, NewPlayMode: 'REPEAT_ALL' });
    });

    it('logs an error when restoring the repeat mode fails', async () => {
      const { device, log, turnOn } = setup({ tracks: [track({ repeatContinuously: true })] });

      await turnOn();
      device.AVTransportService.SetPlayMode.mockRejectedValueOnce(new Error('repeat failed'));
      device.emitTransportState('PLAYING');
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(device.RestoreState).toHaveBeenCalledOnce();
      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Restore failed'), 'Kitchen', expect.any(Error));
    });

    it('logs an error when restoring the volume fails', async () => {
      const { device, log, turnOn } = setup();

      await turnOn();
      device.emitTransportState('PLAYING');
      device.currentUri = 'spotify:track:users-choice';
      device.SetVolume.mockRejectedValueOnce(new Error('volume failed'));
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Restore failed'), 'Kitchen', expect.any(Error));
    });

    it('logs an error when stopping after stopAfter fails', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { device, log, turnOn } = setup({ tracks: [track({ stopAfter: 2000 })] });
      device.AVTransportService.Stop.mockRejectedValueOnce(new Error('stop failed'));

      await turnOn();
      device.emitTransportState('PLAYING');
      await advance(2000);
      await flushPromises();

      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Error while stopping device'), 'Kitchen', expect.any(Error));
    });

    it('logs an error when stopping fails as the switch is turned off', async () => {
      const { device, log, turnOn, turnOff } = setup();
      device.AVTransportService.Stop.mockRejectedValueOnce(new Error('stop failed'));

      await turnOn();
      device.emitTransportState('PLAYING');
      await turnOff();

      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Error while stopping device'), 'Kitchen', expect.any(Error));
    });
  });

  describe('no configured device available', () => {
    const notResponding = expect.objectContaining({ hapStatus: HAPStatus.SERVICE_COMMUNICATION_FAILURE });

    it('reports "No Response" and keeps the switch off when it is turned on', async () => {
      const { log, on } = setup({ sonosDeviceNames: ['Bedroom'] });

      await expect(on.handleSet(true)).rejects.toThrow(HapStatusError);
      await expect(on.handleSet(true)).rejects.toEqual(notResponding);

      expect(on.value).toBe(false);
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('was found'), 'Test Switch', 'Bedroom');
    });

    it('reports "No Response" on read until a configured device appears', async () => {
      const devices: FakeSonosDevice[] = [];
      const { on } = setup({}, devices);

      await expect(on.getHandler!()).rejects.toEqual(notResponding);

      devices.push(new FakeSonosDevice('Kitchen'));
      expect(await on.getHandler!()).toBe(false);
    });

    it('can still be turned off', async () => {
      const { on, turnOff } = setup({ sonosDeviceNames: ['Bedroom'] });

      await turnOff();

      expect(on.value).toBe(false);
    });

    it('only warns when triggered by a cron expression', async () => {
      const { log, on, platformAccessory } = setup({ sonosDeviceNames: ['Bedroom'] });

      platformAccessory.turnOnByCron();
      await flushPromises();

      expect(on.value).toBe(false);
      expect(log.warn).toHaveBeenCalledOnce();
    });
  });

  describe('cron', () => {
    it('turns the switch on and plays', async () => {
      const { device, on, platformAccessory } = setup();

      platformAccessory.turnOnByCron();
      await flushPromises();

      expect(on.value).toBe(true);
      expect(await on.getHandler!()).toBe(true);
      expect(device.AVTransportService.Play).toHaveBeenCalledOnce();
    });
  });

  describe('queue', () => {
    function queueSetup(trackOverrides: Partial<SonosSwitchTrack> = {}) {
      const context = setup({ tracks: [track({ trackUri: QUEUE_TRACK, ...trackOverrides })] });
      const { device } = context;
      device.queue = ['x-sonos-spotify:users-first', 'x-sonos-spotify:users-second'];
      device.currentUri = device.queueUri;
      device.queuePosition = 2;
      device.playMode = 'SHUFFLE';
      return context;
    }

    it('switches to the queue when the speaker plays something else', async () => {
      const { device, turnOn } = queueSetup();
      device.currentUri = 'x-rincon-mp3radio://radio';

      await turnOn();

      expect(device.AVTransportService.SetAVTransportURI).toHaveBeenCalledWith(
        { InstanceID: 0, CurrentURI: device.queueUri, CurrentURIMetaData: '' });
      expect(device.AVTransportService.Seek).toHaveBeenCalledWith({ InstanceID: 0, Unit: 'TRACK_NR', Target: '3' });
    });

    it('appends a single track to the queue and plays it from there', async () => {
      const { device, turnOn } = queueSetup({ seekPosition: '00:01:00', volume: 40 });

      await turnOn();

      expect(device.AVTransportService.AddURIToQueue).toHaveBeenCalledWith(expect.objectContaining({
        EnqueuedURI: expect.stringContaining('spotify:track:plugin-track'),
        DesiredFirstTrackNumberEnqueued: 0,
        EnqueueAsNext: false,
      }));
      expect(device.queue).toHaveLength(3);
      expect(device.AVTransportService.SetAVTransportURI).not.toHaveBeenCalled(); // would jump to the first track
      expect(device.AVTransportService.SetPlayMode).toHaveBeenCalledWith({ InstanceID: 0, NewPlayMode: 'NORMAL' });
      expect(device.AVTransportService.Seek).toHaveBeenCalledWith({ InstanceID: 0, Unit: 'TRACK_NR', Target: '3' });
      expect(device.AVTransportService.Seek).toHaveBeenCalledWith({ InstanceID: 0, Unit: 'REL_TIME', Target: '00:01:00' });
      expect(device.SetVolume).toHaveBeenCalledWith(40);
      expect(device.SetAVTransportURI).not.toHaveBeenCalled();

      const order = (fn: { mock: { invocationCallOrder: number[] } }) => fn.mock.invocationCallOrder[0];
      expect(order(device.GetState)).toBeLessThan(order(device.AVTransportService.AddURIToQueue));
      expect(order(device.AVTransportService.SetPlayMode)).toBeLessThan(order(device.AVTransportService.AddURIToQueue));
      expect(order(device.AVTransportService.Seek)).toBeLessThan(order(device.AVTransportService.Play));
    });

    it('removes the track and restores the state and play mode when it has stopped', async () => {
      const { device, on, turnOn } = queueSetup();

      await turnOn();
      device.emitTransportState('PLAYING');
      device.emitTransportState('STOPPED');
      await flushPromises();

      // Turning shuffle back on reshuffled the queue: the previous track is now the first one.
      expect(device.queue).toEqual(['x-sonos-spotify:users-second', 'x-sonos-spotify:users-first']);
      expect(device.AVTransportService.SetPlayMode).toHaveBeenLastCalledWith({ InstanceID: 0, NewPlayMode: 'SHUFFLE' });
      const saved = await savedState(device);
      expect(device.RestoreState).toHaveBeenCalledWith({ ...saved, positionInfo: { ...saved.positionInfo, Track: 1 } }, 60);
      expect(device.AVTransportService.Seek).toHaveBeenLastCalledWith({ InstanceID: 0, Unit: 'TRACK_NR', Target: '1' });
      const last = (fn: { mock: { invocationCallOrder: number[] } }) => fn.mock.invocationCallOrder.at(-1)!;
      expect(last(device.AVTransportService.SetPlayMode)).toBeLessThan(last(device.AVTransportService.Seek));
      expect(last(device.AVTransportService.Seek)).toBeLessThan(last(device.RestoreState));
      expect(on.value).toBe(false);
    });

    it('selects the previous track by its number when shuffle was off', async () => {
      const { device, turnOn } = queueSetup();
      device.playMode = 'REPEAT_ALL';
      device.queuePosition = 1;

      await turnOn();
      device.emitTransportState('PLAYING');
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(device.queue).toEqual(['x-sonos-spotify:users-first', 'x-sonos-spotify:users-second']);
      expect(device.AVTransportService.Seek).toHaveBeenLastCalledWith({ InstanceID: 0, Unit: 'TRACK_NR', Target: '1' });
      expect(device.RestoreState).toHaveBeenCalledWith(await savedState(device), 60);
      expect(device.ContentDirectoryService.BrowseParsed).toHaveBeenCalledTimes(1); // only the removal check
    });

    it('keeps the previous track number when the track is no longer in the reshuffled queue', async () => {
      const { device, turnOn } = queueSetup();

      await turnOn();
      device.emitTransportState('PLAYING');
      device.queue[0] = 'x-sonos-spotify:users-replacement'; // users-second, changed in the Sonos app
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(device.RestoreState).toHaveBeenCalledWith(await savedState(device), 60);
      expect(device.AVTransportService.Seek).toHaveBeenLastCalledWith({ InstanceID: 0, Unit: 'TRACK_NR', Target: '2' });
    });

    it('searches the reshuffled queue page by page', async () => {
      const { device, turnOn } = queueSetup();
      const others = Array.from({ length: 150 }, (_, i) => `x-sonos-spotify:other-${i}`);
      device.queue = [...others, 'x-sonos-spotify:users-target'];
      device.queuePosition = device.queue.length;

      await turnOn();
      device.emitTransportState('PLAYING');
      device.emitTransportState('STOPPED');
      await flushPromises();

      const target = device.queue.indexOf('x-sonos-spotify:users-target') + 1;
      expect(target).toBeGreaterThan(100);
      expect(device.AVTransportService.Seek).toHaveBeenLastCalledWith(
        { InstanceID: 0, Unit: 'TRACK_NR', Target: String(target) });
    });

    it('restores the full state when its track has played to the end of the queue', async () => {
      const { device, on, turnOn } = queueSetup();

      await turnOn();
      device.emitTransportState('PLAYING');
      device.finishQueue();
      await flushPromises();

      expect(device.queue).toHaveLength(2);
      expect(device.RestoreState).toHaveBeenCalledOnce();
      expect(device.AVTransportService.SetPlayMode).toHaveBeenLastCalledWith({ InstanceID: 0, NewPlayMode: 'SHUFFLE' });
      expect(on.value).toBe(false);
    });

    it('keeps another source the user switched to when playback stops', async () => {
      const { device, turnOn } = queueSetup({ volume: 40 });

      await turnOn();
      device.emitTransportState('PLAYING');
      device.currentUri = 'x-rincon-mp3radio://http://example.com/users-radio'; // selected in the Sonos app
      device.relTime = '0:00:00';
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(device.RestoreState).not.toHaveBeenCalled();
      expect(device.SetVolume).toHaveBeenLastCalledWith(25);
    });

    it('keeps another queue track that stopped in the middle', async () => {
      const { device, turnOn } = queueSetup();

      await turnOn();
      device.emitTransportState('PLAYING');
      device.queuePosition = 1; // selected in the Sonos app
      device.relTime = '0:00:42';
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(device.RestoreState).not.toHaveBeenCalled();
      expect(device.queue).toHaveLength(2);
    });

    it('keeps another queue track that stopped at its start', async () => {
      const { device, turnOn } = queueSetup();

      await turnOn();
      device.emitTransportState('PLAYING');
      device.queuePosition = 2; // selected in the Sonos app
      device.relTime = '0:00:00';
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(device.RestoreState).not.toHaveBeenCalled();
    });

    it('repeats the track via the play mode', async () => {
      const { device, turnOn } = queueSetup({ repeatContinuously: true });

      await turnOn();

      expect(device.AVTransportService.SetPlayMode).toHaveBeenCalledWith({ InstanceID: 0, NewPlayMode: 'REPEAT_ONE' });
      expect(device.SetRepeat).not.toHaveBeenCalled();
    });

    it('pauses the track after stopAfter milliseconds and restores the state', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { device, on, turnOn } = queueSetup({ stopAfter: 2000 });

      await turnOn();
      device.emitTransportState('PLAYING');
      await advance(2000);
      await flushPromises();

      expect(device.AVTransportService.Pause).toHaveBeenCalledOnce();
      expect(device.AVTransportService.Stop).not.toHaveBeenCalled();
      expect(on.value).toBe(false);
      expect(device.queue).toHaveLength(2);
      expect(device.RestoreState).toHaveBeenCalledOnce();
    });

    it('keeps another queue track the user selected, but removes its own and restores volume and play mode', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { device, on, turnOn } = queueSetup({ stopAfter: 2000, volume: 40 });

      await turnOn();
      device.emitTransportState('PLAYING');
      device.queuePosition = 1; // selected in the Sonos app
      await advance(2000);

      expect(device.AVTransportService.Stop).not.toHaveBeenCalled();
      expect(device.RestoreState).not.toHaveBeenCalled();
      expect(device.queue).toHaveLength(2);
      expect(device.SetVolume).toHaveBeenLastCalledWith(25);
      expect(device.AVTransportService.SetPlayMode).toHaveBeenLastCalledWith({ InstanceID: 0, NewPlayMode: 'SHUFFLE' });
      expect(on.value).toBe(false);
    });

    it('stops after stopAfter when the playing track cannot be determined', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { device, log, turnOn } = queueSetup({ stopAfter: 2000 });

      await turnOn();
      device.emitTransportState('PLAYING');
      device.AVTransportService.GetPositionInfo.mockRejectedValueOnce(new Error('timeout'));
      await advance(2000);

      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Could not determine'), 'Kitchen', expect.any(Error));
      expect(device.AVTransportService.Pause).toHaveBeenCalledOnce();
    });

    it('tells its own entry apart from the same track elsewhere in the queue', async () => {
      const { device, turnOff, turnOn } = queueSetup();

      await turnOn();
      device.emitTransportState('PLAYING');
      device.queue[0] = device.queue[2];
      device.queuePosition = 1;
      await turnOff();

      expect(device.AVTransportService.Stop).not.toHaveBeenCalled();
    });

    it('does not remove an entry when the queue has changed in the meantime', async () => {
      const { device, log, turnOn } = queueSetup();

      await turnOn();
      device.emitTransportState('PLAYING');
      device.queue.unshift('x-sonos-spotify:added-by-user');
      device.queuePosition = 4;
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(device.AVTransportService.RemoveTrackFromQueue).not.toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('has changed'), 'Kitchen', 'Test Switch');
    });

    it('removes the track again when playback fails', async () => {
      const { device, log, on, turnOn } = queueSetup();
      device.AVTransportService.Play.mockRejectedValueOnce(new Error('play failed'));

      await turnOn();

      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Error while playing track'), 'Kitchen', expect.any(Error));
      expect(device.queue).toHaveLength(2);
      expect(on.value).toBe(false);
    });

    it('logs an error when the track cannot be removed', async () => {
      const { device, log, turnOn } = queueSetup();

      await turnOn();
      device.AVTransportService.RemoveTrackFromQueue.mockRejectedValueOnce(new Error('timeout'));
      device.emitTransportState('PLAYING');
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Could not remove'), 'Kitchen', expect.any(Error));
      expect(device.RestoreState).toHaveBeenCalledOnce();
    });

    // Stopping in the middle of a Spotify track makes the restored track play the plugin track's audio.
    it('pauses instead of stopping and restores when the switch is turned off', async () => {
      const { device, turnOff, turnOn } = queueSetup();

      await turnOn();
      device.emitTransportState('PLAYING');
      await turnOff();

      expect(device.AVTransportService.Pause).toHaveBeenCalledOnce();
      expect(device.AVTransportService.Stop).not.toHaveBeenCalled();
      expect(device.queue).toHaveLength(2);
      expect(device.RestoreState).toHaveBeenCalledOnce();
    });

    it('does not stop another track the user selected when the switch is turned off', async () => {
      const { device, turnOff, turnOn } = queueSetup();

      await turnOn();
      device.emitTransportState('PLAYING');
      device.queuePosition = 1;
      await turnOff();

      expect(device.AVTransportService.Stop).not.toHaveBeenCalled();
      expect(device.RestoreState).not.toHaveBeenCalled();
      expect(device.queue).toHaveLength(2);
    });

    it('removes the track of a switch it takes over from', async () => {
      const { device, addSwitch, turnOn } = queueSetup();
      const second = addSwitch({ name: 'Doorbell', tracks: [track({ trackUri: 'spotify:track:doorbell' })] });

      await turnOn();
      device.emitTransportState('PLAYING');
      await second.turnOn();

      expect(device.queue).toHaveLength(3);
      expect(device.queue[2]).toContain('spotify:track:doorbell');
      expect(device.queuePosition).toBe(3);
    });

    it('plays from the own queue of a group member', async () => {
      const coordinator = new FakeSonosDevice('Living Room');
      const member = new FakeSonosDevice('Kitchen').joinGroupOf(coordinator);
      const { turnOn } = setup({ tracks: [track({ trackUri: QUEUE_TRACK })] }, [member, coordinator]);

      await turnOn();

      expect(member.queue).toHaveLength(1);
      expect(member.currentUri).toBe(member.queueUri);
      expect(member.IsCoordinator).toBe(true);
      expect(coordinator.AVTransportService.AddURIToQueue).not.toHaveBeenCalled();
    });

    it.each([
      ['a Spotify track', 'spotify:track:abc', true],
      ['a Sonos track URI of another service', 'x-sonos-http:librarytrack%3ai.abc.mp4?sid=204&flags=8224&sn=1', true],
      ['an audio file', 'http://192.168.0.3/doorbell.mp3', true],
      ['a radio stream URL', 'http://stream.example.com/live', false],
      ['a TuneIn station', 'x-sonosapi-stream:tunein%3a9464?sid=303&flags=8232&sn=2', false],
      ['a mp3 radio stream', 'x-rincon-mp3radio://http://stream.example.com/radio.m3u', false],
      ['a Spotify album', 'spotify:album:abc', false],
    ])('decides whether %s is played via the queue', async (_name, trackUri, viaQueue) => {
      const { device, turnOn } = setup({ tracks: [track({ trackUri })] });

      await turnOn();

      expect(device.AVTransportService.AddURIToQueue).toHaveBeenCalledTimes(viaQueue ? 1 : 0);
      expect(device.SetAVTransportURI).toHaveBeenCalledTimes(viaQueue ? 0 : 1);
    });
  });

  describe('the user selected something else in the meantime', () => {
    it('restores the repeat mode when the user selected something else in the meantime', async () => {
      const { device, turnOn } = setup({ tracks: [track({ repeatContinuously: true })] });

      await turnOn();
      device.emitTransportState('PLAYING');
      device.currentUri = 'spotify:track:users-choice';
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(device.AVTransportService.SetPlayMode).toHaveBeenLastCalledWith({ InstanceID: 0, NewPlayMode: 'NORMAL' });
    });

    it('does not stop music the user switched to before stopAfter elapsed', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { device, turnOn } = setup({ tracks: [track({ stopAfter: 2000 })] });

      await turnOn();
      device.emitTransportState('PLAYING');
      // The user picks another track in the Sonos app; Sonos goes straight to PLAYING without STOPPED.
      device.currentUri = 'spotify:track:users-choice';
      device.emitTransportState('TRANSITIONING');
      device.emitTransportState('PLAYING');
      await advance(2000);

      expect(device.AVTransportService.Stop).not.toHaveBeenCalled();
      expect(device.SetVolume).toHaveBeenLastCalledWith(25);
    });
  });

  describe('noticing right away that the user selected something else', () => {
    it('releases the speaker as soon as another queue track plays', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { device, on, turnOn } = setup({ tracks: [track({ trackUri: QUEUE_TRACK, stopAfter: 2000, volume: 40 })] });
      device.queue = ['x-sonos-spotify:users-first'];
      device.currentUri = device.queueUri;
      device.playMode = 'REPEAT_ALL';

      await turnOn();
      device.emitTransportState('PLAYING');
      device.queuePosition = 1; // selected in the Sonos app
      device.emitTrackUri('x-sonos-spotify:users-first');
      await flushPromises();

      expect(device.queue).toEqual(['x-sonos-spotify:users-first']);
      expect(device.SetVolume).toHaveBeenLastCalledWith(25);
      expect(device.AVTransportService.SetPlayMode).toHaveBeenLastCalledWith({ InstanceID: 0, NewPlayMode: 'REPEAT_ALL' });
      expect(on.value).toBe(false);

      await advance(2000);
      expect(device.AVTransportService.Stop).not.toHaveBeenCalled();
      expect(device.RestoreState).not.toHaveBeenCalled();
    });

    it('releases the speaker as soon as the user selects another source', async () => {
      const { device, on, turnOn } = setup({ tracks: [track({ volume: 40 })] });

      await turnOn();
      device.emitTransportState('PLAYING');
      device.currentUri = 'x-sonosapi-stream:users-radio';
      device.emitTrackUri('x-sonosapi-stream:users-radio');
      await flushPromises();

      expect(device.SetVolume).toHaveBeenLastCalledWith(25);
      expect(device.RestoreState).not.toHaveBeenCalled();
      expect(on.value).toBe(false);
    });

    it('keeps playing when the track URI changes but its own track is still playing', async () => {
      const { device, on, turnOn } = setup();

      await turnOn();
      device.emitTransportState('PLAYING');
      device.emitTrackUri('x-sonosapi-hls:next-programme-on-the-plugin-stream');
      await flushPromises();

      expect(device.SetVolume).not.toHaveBeenCalledWith(25);
      expect(on.value).toBe(true);
    });

    it('ignores track changes before its own track plays', async () => {
      const { device, on, turnOn } = setup({ tracks: [track({ trackUri: QUEUE_TRACK })] });
      device.queue = ['x-sonos-spotify:users-first'];
      device.currentUri = device.queueUri;
      device.AVTransportService.Seek.mockImplementationOnce(async (input: { Target: string }) => {
        device.emitTrackUri('x-sonos-spotify:users-first'); // reported while the plugin track is still starting
        await flushPromises();
        device.queuePosition = Number(input.Target);
        return true;
      });

      await turnOn();
      device.emitTransportState('PLAYING');
      await flushPromises();

      expect(device.queue).toHaveLength(2);
      expect(on.value).toBe(true);
    });

    it('keeps playing when the playing track cannot be determined', async () => {
      const { device, on, turnOn } = setup({ tracks: [track({ trackUri: QUEUE_TRACK })] });

      await turnOn();
      device.emitTransportState('PLAYING');
      device.AVTransportService.GetPositionInfo.mockRejectedValueOnce(new Error('timeout'));
      device.emitTrackUri('x-sonos-spotify:something');
      await flushPromises();

      expect(on.value).toBe(true);
      expect(device.queue).toHaveLength(1);
    });

    it('restores the full state only once when its track plays to the end of the queue', async () => {
      const { device, log, turnOn } = setup({ tracks: [track({ trackUri: QUEUE_TRACK, volume: 40 })] });
      device.queue = ['x-sonos-spotify:users-first'];
      device.currentUri = device.queueUri;

      await turnOn();
      device.emitTransportState('PLAYING');
      device.finishQueue(); // STOPPED, then the URI of track 1
      await flushPromises();

      expect(device.RestoreState).toHaveBeenCalledOnce();
      expect(device.SetVolume).not.toHaveBeenCalledWith(25);
      expect(log.debug).not.toHaveBeenCalledWith(expect.stringContaining('plays something else'), expect.anything());
    });
  });

  describe('restoring metadata', () => {
    it('escapes metadata values, which the library sends unescaped', async () => {
      const { device, turnOn } = setup();
      const coverUrl = 'https://example.com/image?w=60&image=logo.png&partnerId=tunein';
      device.GetState.mockResolvedValueOnce({
        volume: 25,
        transportState: 'PLAYING',
        mediaInfo: {
          CurrentURI: 'x-sonosapi-stream:tunein%3a9464?sid=303&flags=8232&sn=2',
          CurrentURIMetaData: { Title: 'Simon & Garfunkel <live>', AlbumArtUri: coverUrl, ItemId: -1 },
        },
      } as never);

      await turnOn();
      device.emitTransportState('PLAYING');
      device.emitTransportState('STOPPED');
      await flushPromises();

      type RestoredState = { mediaInfo: { CurrentURI: string, CurrentURIMetaData: unknown } };
      const restored = device.RestoreState.mock.calls[0][0] as RestoredState;
      expect(restored.mediaInfo.CurrentURI).toBe('x-sonosapi-stream:tunein%3a9464?sid=303&flags=8232&sn=2');
      expect(restored.mediaInfo.CurrentURIMetaData).toEqual({
        Title: 'Simon &amp; Garfunkel &lt;live&gt;',
        AlbumArtUri: 'https://example.com/image?w=60&amp;image=logo.png&amp;partnerId=tunein',
        ItemId: -1,
      });
    });

    it('leaves escaping to the library when it escapes itself (2.7.1+)', async () => {
      vi.resetModules();
      const library = await import('@svrooij/sonos/lib/index.js');
      vi.spyOn(library.MetaDataHelper, 'TrackToMetaData').mockReturnValue('<dc:title>&amp;</dc:title>');
      const { SonosControlPlatformAccessory: WithNewerLibrary } = await import('../src/platformAccessory.js');
      const { device, turnOn } = setup({}, undefined, WithNewerLibrary);
      const state = {
        volume: 25,
        transportState: 'PLAYING',
        mediaInfo: { CurrentURI: 'x-sonosapi-stream:tunein%3a9464', CurrentURIMetaData: { Title: 'Simon & Garfunkel' } },
      };
      device.GetState.mockResolvedValueOnce(state as never);

      await turnOn();
      device.emitTransportState('PLAYING');
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(device.RestoreState).toHaveBeenCalledWith(state, 60);
    });

    it('keeps metadata given as a string', async () => {
      const { device, turnOn } = setup();
      const mediaInfo = { CurrentURI: 'x-rincon-queue:RINCON_X#0', CurrentURIMetaData: '' };
      const state = { volume: 25, transportState: 'PLAYING', mediaInfo };
      device.GetState.mockResolvedValueOnce(state as never);

      await turnOn();
      device.emitTransportState('PLAYING');
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(device.RestoreState).toHaveBeenCalledWith(state, 60);
    });
  });

  describe('triggered again while playing', () => {
    it('keeps playing and restores the original state', async () => {
      const { device, turnOn } = setup();

      await turnOn();
      const originalState = await savedState(device);
      device.emitTransportState('PLAYING');

      await turnOn(); // e.g. by a cron expression or a HomeKit scene
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(device.SetAVTransportURI).toHaveBeenCalledOnce();
      expect(device.AVTransportService.Play).toHaveBeenCalledOnce();
      expect(device.RestoreState).toHaveBeenCalledWith(originalState, 60);
    });

    it('keeps the running stopAfter timer', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { device, turnOn } = setup({ tracks: [track({ stopAfter: 2000 })] });

      await turnOn();
      device.emitTransportState('PLAYING');
      await advance(1500);
      await turnOn();
      await advance(500);

      expect(device.AVTransportService.Stop).toHaveBeenCalledOnce();
    });
  });

  describe('another switch takes over the speaker', () => {
    it('stops the first switch and restores the state from before the first switch', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { device, addSwitch, ...first } = setup({ tracks: [track({ stopAfter: 2000 })] });
      const second = addSwitch({ name: 'Doorbell', tracks: [track({ trackUri: 'x-rincon-mp3radio://http://example.com/doorbell' })] });

      await first.turnOn();
      const originalState = await savedState(device);
      device.emitTransportState('PLAYING');
      await second.turnOn();
      device.emitTransportState('PLAYING');
      await advance(2000);

      expect(first.on.value).toBe(false);
      expect(second.on.value).toBe(true);
      expect(device.currentUri).toBe('x-rincon-mp3radio://http://example.com/doorbell');
      expect(device.AVTransportService.Stop).not.toHaveBeenCalled(); // the first switch's stopAfter

      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(device.GetState).toHaveBeenCalledOnce();
      expect(device.RestoreState).toHaveBeenCalledOnce();
      expect(device.RestoreState).toHaveBeenCalledWith(originalState, 60);
      expect(second.on.value).toBe(false);
    });

    it('takes over while the first switch is still starting', async () => {
      const { device, addSwitch, ...first } = setup();
      const second = addSwitch({ name: 'Doorbell', tracks: [track({ trackUri: 'x-rincon-mp3radio://http://example.com/doorbell' })] });

      const firstTurnOn = first.turnOn();
      await second.turnOn();
      await firstTurnOn;

      expect(device.GetState).toHaveBeenCalledOnce();
      expect(device.SetAVTransportURI).toHaveBeenCalledOnce();
      expect(device.SetAVTransportURI).toHaveBeenCalledWith('x-rincon-mp3radio://http://example.com/doorbell');
      expect(first.on.value).toBe(false);
    });

    it('is not stopped when the first switch is turned off afterwards', async () => {
      const { device, addSwitch, ...first } = setup();
      const second = addSwitch({ name: 'Doorbell' });

      await first.turnOn();
      device.emitTransportState('PLAYING');
      await second.turnOn();
      await first.turnOff();

      expect(device.AVTransportService.Stop).not.toHaveBeenCalled();
      expect(second.on.value).toBe(true);
    });

    it('takes over while the first switch is being turned off', async () => {
      const { device, addSwitch, ...first } = setup();
      const second = addSwitch({ name: 'Doorbell', tracks: [track({ trackUri: 'x-rincon-mp3radio://http://example.com/doorbell' })] });

      await first.turnOn();
      const originalState = await savedState(device);
      device.emitTransportState('PLAYING');
      const firstTurnOff = first.turnOff();
      await second.turnOn();
      await firstTurnOff;
      device.emitTransportState('PLAYING');
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(device.RestoreState).toHaveBeenCalledOnce();
      expect(device.RestoreState).toHaveBeenCalledWith(originalState, 60);
    });

    it('only takes over the shared speaker', async () => {
      const kitchen = new FakeSonosDevice('Kitchen');
      const office = new FakeSonosDevice('Office');
      const { addSwitch, ...first } = setup({}, [kitchen, office]);
      const second = addSwitch({ name: 'Doorbell', sonosDeviceNames: ['Kitchen', 'Office'] });

      await first.turnOn();
      kitchen.emitTransportState('PLAYING');
      await second.turnOn();

      expect(kitchen.AVTransportService.Play).toHaveBeenCalledTimes(2);
      expect(office.AVTransportService.Play).toHaveBeenCalledOnce();
      expect(kitchen.GetState).toHaveBeenCalledOnce();
    });
  });

  describe('devices', () => {
    it('only plays on the devices configured for the switch', async () => {
      const kitchen = new FakeSonosDevice('Kitchen');
      const office = new FakeSonosDevice('Office');
      const { turnOn } = setup({ tracks: [track({ isNativeNotification: true })] }, [kitchen, office]);

      await turnOn();

      expect(kitchen.PlayNotificationAudioClip).toHaveBeenCalledOnce();
      expect(office.PlayNotificationAudioClip).not.toHaveBeenCalled();
    });

    it('plays on every configured device', async () => {
      const kitchen = new FakeSonosDevice('Kitchen');
      const office = new FakeSonosDevice('Office');
      const { turnOn } = setup({ sonosDeviceNames: ['Kitchen', 'Office'] }, [kitchen, office]);

      await turnOn();

      expect(kitchen.AVTransportService.Play).toHaveBeenCalledOnce();
      expect(office.AVTransportService.Play).toHaveBeenCalledOnce();
    });

    it('picks a random track per device', async () => {
      const kitchen = new FakeSonosDevice('Kitchen');
      const office = new FakeSonosDevice('Office');
      vi.spyOn(Math, 'random').mockReturnValueOnce(0).mockReturnValueOnce(0.99);
      const { turnOn } = setup({
        sonosDeviceNames: ['Kitchen', 'Office'],
        tracks: [track({ trackUri: 'x-rincon-mp3radio://first' }), track({ trackUri: 'x-rincon-mp3radio://second' })],
      }, [kitchen, office]);

      await turnOn();

      expect(kitchen.SetAVTransportURI).toHaveBeenCalledWith('x-rincon-mp3radio://first');
      expect(office.SetAVTransportURI).toHaveBeenCalledWith('x-rincon-mp3radio://second');
    });

  });

  describe('turning the switch off', () => {
    it('stops the plugin track and restores the previous state', async () => {
      const { device, turnOn, turnOff } = setup();

      await turnOn();
      device.emitTransportState('PLAYING');
      await turnOff();

      expect(device.AVTransportService.Stop).toHaveBeenCalledOnce();
      expect(device.RestoreState).toHaveBeenCalledWith(await savedState(device), 60);
    });

    it('does not stop music the plugin did not start', async () => {
      const { device, turnOff } = setup();

      await turnOff();

      expect(device.AVTransportService.Stop).not.toHaveBeenCalled();
      expect(device.RestoreState).not.toHaveBeenCalled();
    });

    it('does not stop the music after a native notification', async () => {
      const { device, turnOn, turnOff } = setup({ tracks: [track({ isNativeNotification: true })] });

      await turnOn();
      await turnOff();

      expect(device.AVTransportService.Stop).not.toHaveBeenCalled();
    });

    it('does not stop again once the track has ended by itself', async () => {
      const { device, turnOn, turnOff } = setup();

      await turnOn();
      device.emitTransportState('PLAYING');
      device.emitTransportState('STOPPED');
      await flushPromises();
      await turnOff();

      expect(device.AVTransportService.Stop).not.toHaveBeenCalled();
      expect(device.RestoreState).toHaveBeenCalledOnce();
    });

    it('stops a track whose playback was not confirmed yet and cleans up its listeners', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { device, turnOn, turnOff } = setup({ tracks: [track({ stopAfter: 2000 })] });

      await turnOn();
      await turnOff();
      device.currentUri = 'spotify:track:users-choice';
      device.emitTransportState('PLAYING');
      await advance(2000);

      expect(device.AVTransportService.Stop).toHaveBeenCalledOnce();
      expect(device.Events.listenerCount('transportState')).toBe(0);
    });

    it('only stops the devices the plugin is playing on', async () => {
      const kitchen = new FakeSonosDevice('Kitchen');
      const office = new FakeSonosDevice('Office');
      const { turnOn, turnOff } = setup({}, [kitchen, office]);

      await turnOn();
      await turnOff();

      expect(kitchen.AVTransportService.Stop).toHaveBeenCalledOnce();
      expect(office.AVTransportService.Stop).not.toHaveBeenCalled();
    });
  });

  describe('group member', () => {
    function groupedKitchen() {
      const livingRoom = new FakeSonosDevice('Living Room');
      const kitchen = new FakeSonosDevice('Kitchen').joinGroupOf(livingRoom);
      return { livingRoom, kitchen };
    }

    it('sends play, seek and stop to the member itself, not to the group coordinator', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { livingRoom, kitchen } = groupedKitchen();
      const { log, turnOn } = setup({ tracks: [track({ seekPosition: '00:01:00', stopAfter: 2000 })] }, [kitchen, livingRoom]);

      await turnOn();
      kitchen.emitTransportState('PLAYING');
      await advance(2000);
      await flushPromises();

      expect(kitchen.AVTransportService.Seek).toHaveBeenCalledOnce();
      expect(kitchen.AVTransportService.Play).toHaveBeenCalledOnce();
      expect(kitchen.AVTransportService.Stop).toHaveBeenCalledOnce();
      expect(livingRoom.AVTransportService.Play).not.toHaveBeenCalled();
      expect(livingRoom.AVTransportService.Seek).not.toHaveBeenCalled();
      expect(livingRoom.AVTransportService.Stop).not.toHaveBeenCalled();
      expect(log.error).not.toHaveBeenCalled();
    });

    it('restores the group membership afterwards', async () => {
      const { livingRoom, kitchen } = groupedKitchen();
      const { turnOn } = setup({}, [kitchen, livingRoom]);

      await turnOn();
      kitchen.emitTransportState('PLAYING');
      kitchen.emitTransportState('STOPPED');
      await flushPromises();

      expect(kitchen.RestoreState).toHaveBeenCalledWith(
        expect.objectContaining({ mediaInfo: { CurrentURI: `x-rincon:${livingRoom.Uuid}` } }), 60);
    });

    it('plays a native notification on the member', async () => {
      const { livingRoom, kitchen } = groupedKitchen();
      const { turnOn } = setup({ tracks: [track({ isNativeNotification: true })] }, [kitchen, livingRoom]);

      await turnOn();

      expect(kitchen.PlayNotificationAudioClip).toHaveBeenCalledOnce();
      expect(livingRoom.PlayNotificationAudioClip).not.toHaveBeenCalled();
    });
  });
  describe('group coordinator', () => {
    function groupedLivingRoom() {
      const livingRoom = new FakeSonosDevice('Living Room');
      const kitchen = new FakeSonosDevice('Kitchen').joinGroupOf(livingRoom);
      return { livingRoom, kitchen };
    }

    const onLivingRoom = { sonosDeviceNames: ['Living Room'], tracks: [track({ volume: 5 })] };

    async function playAndStop(livingRoom: FakeSonosDevice, between = () => {}) {
      livingRoom.emitTransportState('PLAYING');
      between();
      livingRoom.emitTransportState('STOPPED');
      await flushPromises();
      await flushPromises();
    }

    it('hands the group over to a member first, so the group keeps playing without the speaker', async () => {
      const { livingRoom, kitchen } = groupedLivingRoom();
      const { log, turnOn } = setup(onLivingRoom, [livingRoom, kitchen]);

      await turnOn();

      expect(livingRoom.AVTransportService.DelegateGroupCoordinationTo).toHaveBeenCalledWith(
        { InstanceID: 0, NewCoordinator: kitchen.Uuid, RejoinGroup: false });
      expect(livingRoom.AVTransportService.DelegateGroupCoordinationTo.mock.invocationCallOrder[0])
        .toBeLessThan(livingRoom.SetAVTransportURI.mock.invocationCallOrder[0]);
      expect(kitchen.IsCoordinator).toBe(true);
      expect(kitchen.currentUri).toBe('x-sonos-spotify:users-own-music');
      expect(livingRoom.currentUri).toBe(PLUGIN_TRACK);
      expect(log.error).not.toHaveBeenCalled();
    });

    it('does not hand anything over when the speaker plays alone', async () => {
      const livingRoom = new FakeSonosDevice('Living Room');
      const { turnOn } = setup(onLivingRoom, [livingRoom]);

      await turnOn();

      expect(livingRoom.AVTransportService.DelegateGroupCoordinationTo).not.toHaveBeenCalled();
    });

    it('rejoins the group as a member afterwards, the former member stays coordinator', async () => {
      const { livingRoom, kitchen } = groupedLivingRoom();
      const { log, turnOn } = setup(onLivingRoom, [livingRoom, kitchen]);

      await turnOn();
      await playAndStop(livingRoom);

      expect(livingRoom.Coordinator).toBe(kitchen);
      expect(livingRoom.currentUri).toBe(`x-rincon:${kitchen.Uuid}`);
      expect(kitchen.AVTransportService.DelegateGroupCoordinationTo).not.toHaveBeenCalled();
      expect(livingRoom.volume).toBe(25);
      expect(livingRoom.RestoreState).not.toHaveBeenCalled();
      expect(log.error).not.toHaveBeenCalled();
    });

    it('joins the group the former member is in now', async () => {
      const { livingRoom, kitchen } = groupedLivingRoom();
      const office = new FakeSonosDevice('Office');
      const { turnOn } = setup(onLivingRoom, [livingRoom, kitchen, office]);

      await turnOn();
      await playAndStop(livingRoom, () => kitchen.joinGroupOf(office));

      expect(livingRoom.Coordinator).toBe(office);
    });

    it('stays alone when the former member is gone, only the volume is restored', async () => {
      const { livingRoom, kitchen } = groupedLivingRoom();
      const { log, turnOn } = setup(onLivingRoom, [livingRoom, kitchen]);

      await turnOn();
      livingRoom.ZoneGroupTopologyService.GetZoneGroupState.mockResolvedValue({
        ZoneGroupState: `<ZoneGroupState><ZoneGroups><ZoneGroup Coordinator="${livingRoom.Uuid}" ID="x">`
          + `<ZoneGroupMember UUID="${livingRoom.Uuid}" ZoneName="Living Room"/></ZoneGroup></ZoneGroups></ZoneGroupState>`,
      });
      await playAndStop(livingRoom);

      expect(livingRoom.IsCoordinator).toBe(true);
      expect(livingRoom.volume).toBe(25);
      expect(log.error).not.toHaveBeenCalled();
    });

    it('leaves the speaker alone when the user selected something else on it', async () => {
      const { livingRoom, kitchen } = groupedLivingRoom();
      const { turnOn } = setup(onLivingRoom, [livingRoom, kitchen]);

      await turnOn();
      await playAndStop(livingRoom, () => {
        livingRoom.currentUri = 'x-sonos-spotify:users-new-choice';
      });

      expect(livingRoom.IsCoordinator).toBe(true);
      expect(livingRoom.currentUri).toBe('x-sonos-spotify:users-new-choice');
    });

    it('rejoins the group when another switch took over the speaker meanwhile', async () => {
      const { livingRoom, kitchen } = groupedLivingRoom();
      const { addSwitch, turnOn } = setup(onLivingRoom, [livingRoom, kitchen]);
      const second = addSwitch({
        ...onLivingRoom, name: 'Second Switch', tracks: [track({ trackUri: 'x-rincon-mp3radio://http://example.com/second' })],
      });

      await turnOn();
      livingRoom.emitTransportState('PLAYING');
      await second.turnOn();
      await playAndStop(livingRoom);

      expect(livingRoom.AVTransportService.DelegateGroupCoordinationTo).toHaveBeenCalledOnce();
      expect(livingRoom.Coordinator).toBe(kitchen);
    });
  });
});
