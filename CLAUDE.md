# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

Homebridge plugin (platform `GlurzSonosControl`): HomeKit switches that play tracks or native notifications on Sonos speakers via `@svrooij/sonos`. User docs/config options: `README.md`; UI form: `config.schema.json`.

## Commands

- `npm run build` — clean `dist/` and compile
- `npm run lint` — `--max-warnings=0`, any warning fails (CI: lint + test + build on Node 20/22/24). Not run by `watch`.
- `npm test` — type-check tests (`test/tsconfig.json`) + Vitest; `npm run test:watch`, `npm run test:coverage`. Single test: `npx vitest run -t "<name>"`.
- `npm run watch` — build, `npm link`, then nodemon recompiles and restarts Homebridge + UI on changes in `src/` (talks to real Sonos devices)
- `npm run logs` — tail the Homebridge log (`test/hbConfig/homebridge.log`)

Tests (`test/*.test.ts`) use fakes from `test/fakes.ts` instead of real Homebridge/Sonos; Sonos transport events are emitted explicitly via `FakeSonosDevice.emitTransportState()`. Vitest stays on 4.x while Node 20 is supported (Vitest 5 needs Node ≥22.12). Known bugs are documented as `it.fails` tests (expected behavior) — when fixing one, drop `.fails`.

## Local test instance

- `watch` runs `hb-service run -U ./test/hbConfig` with the project-local `homebridge` and `homebridge-config-ui-x` (no global install; the global `npm link` is how Homebridge finds the plugin). UI: http://127.0.0.1:8581. Debug/insecure mode come from `test/hbConfig/.uix-hb-service-homebridge-startup.json`, not CLI flags. Don't add `--stdout` — the UI's log view needs the log file.
- `test/hbConfig/` holds the maintainer's real config, HomeKit pairing keys and accessory cache: gitignored, never commit or delete it.
- `EADDRINUSE` on start means a leftover `hb-service`/`homebridge` process is running.
- Dev needs Node ≥22.12 (Homebridge 2 / UI 5); the plugin itself supports Node ≥20 (`@types/node` stays on 20).
- npm ≥11 only runs install scripts listed in `allowScripts` (`package.json`, pinned per version). After updating the UI or switching Node major: `npm install-scripts ls`, re-approve, `npm rebuild`.
- Homebridge 1.x check: `npm run build && npx homebridge@1 -I -U ./test/hbConfig -D`.

## Conventions

- ESM with `moduleResolution: NodeNext`: relative imports and deep imports into `@svrooij/sonos/lib/...` need an explicit `.js` extension.
- New config options: update `config.schema.json`, parsing/validation in `platform.ts`, and the README tables together.
- The npm package contains only what `files` in `package.json` lists (`dist`, `config.schema.json`); a new runtime file outside `dist/` must be added there. CI packs, installs and loads the tarball.
- **Config changes must be non-breaking.** Existing user configs must keep working: new options are optional with a default; renamed options stay accepted (pattern: `cronExpression` → `cronExpressions` in `parseConfiguration()`, mapped with a deprecation warning). A breaking change needs an explicit decision by the maintainer — point it out and ask first.
- Accessory UUIDs are derived from the switch **name** — renaming a switch creates a new HomeKit accessory (breaks users' automations).
- Two `SonosManager`s exist because one only discovers one Sonos generation; `secondarySonosDeviceIp` adds S1 alongside S2. Devices are read live from the managers at trigger time (`playableSonosDevices`), never snapshotted; the second speaker of a stereo pair (non-coordinator with the coordinator's name) is skipped.
- Group members are played on directly: Sonos takes a member out of its group on `SetAVTransportURI`, and `RestoreState` puts it back. Always use `device.AVTransportService.Play/Stop/Seek` — the library's `device.Play()/Stop()/SeekPosition()` target the group coordinator, which is stale right after the ungroup (verified on real devices). A group **coordinator** would play on the whole group instead: it first hands the group over with `DelegateGroupCoordinationTo(RejoinGroup: false)` (group keeps playing; `BecomeCoordinatorOfStandaloneGroup` stops it), and afterwards only rejoins via `x-rincon:` — taking coordination back (`DelegateGroupCoordinationTo` back) is slow (~5 s) and sometimes continues with the speaker's own queue, which the plugin's stop reset to track 1. Group topology is read live with `readZoneGroups()` (`src/zoneGroups.ts`); the library's `GetParsedZoneGroupState()` throws while groups change.
- Single tracks (`QUEUED_TRACK` in `platformAccessory.ts`) are appended to the speaker's queue and removed afterwards — the new Sonos app shows metadata only for queue playback. Radio/streams are set directly. Before stopping or restoring, the plugin checks its own track is still playing (queue position + URI), so music the user selected meanwhile is left alone. Sonos specifics (verified on real devices): with shuffle, track numbers follow the shuffled order (play mode is set to NORMAL before appending, and the previous track is looked up by URI on restore); any stop of queue playback jumps to track 1 at 0:00:00, so the end of the queue counts as the plugin track having played. The plugin ends its own queue track with Pause, not Stop: after a Stop in the middle of a Spotify track, the restored track (seek to track + time) plays the plugin track's audio while Sonos and the app show the restored one. While the plugin track plays, a track URI change (`SonosEvents.CurrentTrackUri`) triggers the same check, so a user's selection releases the speaker immediately (the library emits the transport state before the track URI, so STOPPED is handled first).
- Plugin tracks per speaker live in `platform.speakerPlaybacks`, shared by all switches: retriggering the playing switch is ignored, another switch takes over and inherits the state to restore. Turning a switch off only stops its own tracks, never other music or native notifications.
