# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project

Homebridge plugin (platform `GlurzSonosControl`) that exposes HomeKit switches which play tracks or native notifications on Sonos speakers. Sonos access goes through `@svrooij/sonos`; scheduled triggers use `cron`. User-facing docs and config options are in `README.md`; the Homebridge UI form is defined in `config.schema.json`.

## Commands

- `npm run build` — clean `dist/` and compile with `tsc`
- `npm run lint` — ESLint on `src/**/*.ts` with `--max-warnings=0` (any warning fails; CI runs lint + build on Node 18 and 20)
- `npm run watch` — build, `npm link`, then nodemon recompiles and restarts `homebridge -I -D` on changes in `src/` (needs a local Homebridge setup and real Sonos devices on the network)

There is no test suite.

## Architecture

- `src/index.ts` registers `SonosControlPlatform` (`src/platform.ts`) with Homebridge.
- **Platform** (`platform.ts`):
  - `parseConfiguration()` maps raw `config.json` into the typed `PluginConfiguration` / `SonosSwitch` / `SonosSwitchTrack` interfaces and validates it (volume, seekPosition, stopAfter, IPs). Invalid values are logged and thrown; the constructor catches this and starts with no switches. It also handles legacy config: the pre-1.0 `notificationSwitches`/`trackSwitches` schema is rejected, and the single `cronExpression` field is migrated to `cronExpressions`.
  - Discovery: a primary `SonosManager` (auto-discovery, or seeded from `sonosDeviceIp`) plus an optional secondary `SonosManager` for `secondarySonosDeviceIp`. One manager only discovers one Sonos generation, so the secondary one exists to support S1 and S2 at the same time. Only **group coordinators** are kept for playback.
  - On `didFinishLaunching`, `restoreOrRegisterSwitches()` creates one accessory per configured switch (UUID derived from the switch **name**, so renaming creates a new accessory), creates cron jobs, and unregisters cached accessories that are no longer configured. Cron jobs are stopped on `shutdown`.
- **Accessory** (`platformAccessory.ts`): one HomeKit Switch per configured switch. When it turns on, a random track is picked per matching coordinator device (matched by `sonosDeviceNames` against the device name):
  - Native notification → `device.PlayNotificationAudioClip` (Sonos restores the previous state itself; not supported on S1).
  - Non-native track → saves the device state and repeat mode, sets the URI, applies seek/volume/repeat, and plays. Transport-state listeners then handle `stopAfter` timers and, on `STOPPED`, reset the switch and restore the previous state. The state is only restored if the stored notification URI is still the current one; otherwise only the volume is restored.

## Conventions

- ESM package (`"type": "module"`): all relative imports (and deep imports into `@svrooij/sonos/lib/...`) need an explicit `.js` extension (`moduleResolution: NodeNext`).
- When adding config options, update all three places together: `config.schema.json`, the parsing/validation in `platform.ts`, and the README tables.
- **Config changes must be non-breaking.** Existing user configs must keep working unchanged: new options are optional with a default, and renamed/replaced options keep being accepted (see the `cronExpression` → `cronExpressions` migration in `parseConfiguration()`: map the legacy field and log a deprecation warning). A breaking config change requires an explicit decision by the maintainer — never introduce one silently; point it out and ask first.
