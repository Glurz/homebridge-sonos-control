import { afterEach, describe, expect, it, vi } from 'vitest';
import { SonosControlPlatformAccessory } from '../src/platformAccessory.js';
import type { SonosControlPlatform } from '../src/platform.js';
import type { SonosSwitch } from '../src/SonosSwitch.js';
import type { SonosSwitchTrack } from '../src/SonosSwitchTrack.js';
import {
  asAccessory, Characteristic, createApi, createLog, FakeAccessory, FakeSonosDevice, flushPromises, HAPStatus, HapStatusError, Service,
} from './fakes.js';

const PLUGIN_TRACK = 'spotify:track:plugin-track';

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

afterEach(() => {
  vi.useRealTimers();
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
      expect(device.GetRepeat).toHaveBeenCalledOnce();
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
      const { device, on, turnOn } = setup();
      device.repeat = 'RepeatAll';

      await turnOn();
      device.emitTransportState('PLAYING');
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(device.RestoreState).toHaveBeenCalledWith(await savedState(device), 60);
      expect(device.SetRepeat).toHaveBeenLastCalledWith('RepeatAll');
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
      vi.advanceTimersByTime(5000);
      expect(device.AVTransportService.Stop).not.toHaveBeenCalled(); // the timer only starts once Sonos reports PLAYING
      device.emitTransportState('PLAYING');

      vi.advanceTimersByTime(1999);
      expect(device.AVTransportService.Stop).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(device.AVTransportService.Stop).toHaveBeenCalledOnce();
    });

    it('cancels the stopAfter timer when the track stopped earlier', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { device, turnOn } = setup({ tracks: [track({ stopAfter: 2000 })] });

      await turnOn();
      device.emitTransportState('PLAYING');
      device.emitTransportState('STOPPED');
      await flushPromises();
      vi.advanceTimersByTime(5000);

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
      ['GetRepeat', (device: FakeSonosDevice) => device.GetRepeat],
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
      vi.advanceTimersByTime(2000);

      expect(device.AVTransportService.Stop).not.toHaveBeenCalled();
    });

    it('keeps the track and stopAfter when the playing track cannot be determined', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { device, log, on, turnOn } = setup({ tracks: [track({ stopAfter: 2000 })] });
      device.AVTransportService.GetMediaInfo.mockRejectedValueOnce(new Error('timeout'));

      await turnOn();
      device.emitTransportState('PLAYING');
      vi.advanceTimersByTime(2000);

      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Could not determine'), 'Kitchen', expect.any(Error));
      expect(on.value).toBe(true);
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
      const { device, log, turnOn } = setup();
      device.repeat = 'RepeatAll';
      device.RestoreState.mockRejectedValueOnce(new Error('restore failed'));

      await turnOn();
      device.emitTransportState('PLAYING');
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(log.error).toHaveBeenCalledWith(expect.stringContaining('Restore failed'), 'Kitchen', expect.any(Error));
      expect(device.SetRepeat).toHaveBeenLastCalledWith('RepeatAll');
    });

    it('logs an error when restoring the repeat mode fails', async () => {
      const { device, log, turnOn } = setup();

      await turnOn();
      device.SetRepeat.mockRejectedValueOnce(new Error('repeat failed'));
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
      vi.advanceTimersByTime(2000);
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
      vi.advanceTimersByTime(1500);
      await turnOn();
      vi.advanceTimersByTime(500);

      expect(device.AVTransportService.Stop).toHaveBeenCalledOnce();
    });
  });

  describe('another switch takes over the speaker', () => {
    it('stops the first switch and restores the state from before the first switch', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { device, addSwitch, ...first } = setup({ tracks: [track({ stopAfter: 2000 })] });
      const second = addSwitch({ name: 'Doorbell', tracks: [track({ trackUri: 'spotify:track:doorbell' })] });

      await first.turnOn();
      const originalState = await savedState(device);
      device.emitTransportState('PLAYING');
      await second.turnOn();
      device.emitTransportState('PLAYING');
      vi.advanceTimersByTime(2000);

      expect(first.on.value).toBe(false);
      expect(second.on.value).toBe(true);
      expect(device.currentUri).toBe('spotify:track:doorbell');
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
      const second = addSwitch({ name: 'Doorbell', tracks: [track({ trackUri: 'spotify:track:doorbell' })] });

      const firstTurnOn = first.turnOn();
      await second.turnOn();
      await firstTurnOn;

      expect(device.GetState).toHaveBeenCalledOnce();
      expect(device.SetAVTransportURI).toHaveBeenCalledOnce();
      expect(device.SetAVTransportURI).toHaveBeenCalledWith('spotify:track:doorbell');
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
      const second = addSwitch({ name: 'Doorbell', tracks: [track({ trackUri: 'spotify:track:doorbell' })] });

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
        tracks: [track({ trackUri: 'spotify:track:first' }), track({ trackUri: 'spotify:track:second' })],
      }, [kitchen, office]);

      await turnOn();

      expect(kitchen.SetAVTransportURI).toHaveBeenCalledWith('spotify:track:first');
      expect(office.SetAVTransportURI).toHaveBeenCalledWith('spotify:track:second');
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
      vi.advanceTimersByTime(2000);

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
      vi.advanceTimersByTime(2000);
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

  describe('known bugs', () => {
    it.fails('restores the state when the track stops before the plugin stored the playing track', async () => {
      const { device, turnOn } = setup();
      // Very short track: PLAYING and STOPPED arrive before Play() has resolved.
      device.AVTransportService.Play.mockImplementationOnce(async () => {
        device.emitTransportState('PLAYING');
        device.emitTransportState('STOPPED');
        return true;
      });

      await turnOn();
      await flushPromises();

      expect(device.RestoreState).toHaveBeenCalled();
    });

    it.fails('restores the repeat mode when the user selected something else in the meantime', async () => {
      const { device, turnOn } = setup({ tracks: [track({ repeatContinuously: true })] });

      await turnOn();
      device.emitTransportState('PLAYING');
      device.currentUri = 'spotify:track:users-choice';
      device.emitTransportState('STOPPED');
      await flushPromises();

      expect(device.SetRepeat).toHaveBeenLastCalledWith('Off');
    });

    it.fails('does not stop music the user switched to before stopAfter elapsed', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      const { device, turnOn } = setup({ tracks: [track({ stopAfter: 2000 })] });

      await turnOn();
      device.emitTransportState('PLAYING');
      // The user picks another track in the Sonos app; Sonos goes straight to PLAYING without STOPPED.
      device.currentUri = 'spotify:track:users-choice';
      device.emitTransportState('TRANSITIONING');
      device.emitTransportState('PLAYING');
      vi.advanceTimersByTime(2000);

      expect(device.AVTransportService.Stop).not.toHaveBeenCalled();
    });
  });
});
