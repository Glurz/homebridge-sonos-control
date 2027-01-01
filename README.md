# Homebridge Sonos Control Plugin
[![verified-by-homebridge](https://img.shields.io/badge/homebridge-verified-blueviolet?color=%23491F59&style=for-the-badge&logoColor=%23FFFFFF&logo=homebridge)](https://github.com/homebridge/homebridge/wiki/Verified-Plugins)

## ✨ Introduction

The **Homebridge Sonos Control Plugin** allows you to configure HomeKit switches to play (native) notifications or tracks on your Sonos devices.
If multiple tracks are configured for a switch, a track is selected at random.

## 🔧 Installation

Typically, you install the plugin via Homebridge's web UI.
For manual installation, use:

```sh
npm install -g homebridge-sonos-control
```

## 📄 Configuration

Configuration is done in `config.json` or via web UI.

### 📢 Example Configuration

```json
{
  "switches": [
    {
      "name": "Vecna Clock Bedroom",
      "sonosDeviceNames": [
        "Bedroom"
      ],
      "onlyWhenPlaying": false,
      "tracks": [
        {
          "trackUri": "http://192.168.0.3/stranger-things-clock2.mp3",
          "nativeNotification": true
        }
      ],
      "cronExpressions": ["0 * * * *"]
    },
    {
      "name": "Radio Stream Livingroom",
      "sonosDeviceNames": [
        "Livingroom"
      ],
      "onlyWhenPlaying": false,
      "tracks": [
        {
          "trackUri": "x-rincon-mp3radio://http://stream.srg-ssr.ch/drs3/mp3_128.m3u",
          "nativeNotification": false,
          "volume": 30
        }
      ]
    },
    {
      "name": "Random Track Kitchen & Children",
      "sonosDeviceNames": [
        "Kitchen", "Children"
      ],
      "onlyWhenPlaying": false,
      "tracks": [
        {
          "trackUri": "spotify:track:1NVi9hztbG04tDrxvdv7Om",
          "nativeNotification": false,
          "stopAfter": 2000
        },
        {
          "trackUri": "spotify:track:3dPQuX8Gs42Y7b454ybpMR",
          "nativeNotification": false,
          "seekPosition": "00:03:27",
          "stopAfter": 3000
        }
      ]
    }
  ],
  "platform": "GlurzSonosControl"
}
```

## 📊 Configuration Options

### Switch
| Field              | Type            | Description                                                                                                                                                   |
|--------------------|-----------------|---------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `name`             | string          | Name of the switch in HomeKit. (required)                                                                                                                     |
| `sonosDeviceNames` | string[]        | Names of the Sonos devices that will play the notification. (required)                                                                                        |
| `onlyWhenPlaying`  | boolean         | Only play this notification if the device is already playing. (default: false)                                                                                |
| `tracks`           | array of tracks | The definition of one or more tracks / notifications to be played by this switch. If more than one track is configured, one is selected at random. (required) |
| `cronExpressions`  | string[]        | One or more cron expressions to trigger this switch. See https://www.npmjs.com/package/cron?activeTab=readme (optional) |


### Track
| Field                | Type                  | Description                                                                                                                                                   |
|----------------------|-----------------------|---------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `trackUri`           | string (URL)          | The URI of the track / notification to be played. Can be any URI Sonos understands. For native notifications, a MP3 or WAF file must be specified. (required) |
| `volume`             | number (1-100)        | Volume of the notification. Uses the devices volume if not specified. (optional)                                                                              |
| `nativeNotification` | boolean               | Whether the native Sonos notification should be used. See description below. S1 devices do not support native notifications. (default: true)                  |
| `seekPosition`       | string (`hh:mm:ss`)   | Start time in the track. Not available for native notifications. (optional)                                                                                   |
| `stopAfter`          | number (milliseconds) | Stops playback after given amount of milliseconds. Not available for native notifications. (optional)                                                         |
| `repeatContinuously` | boolean               | Plays the track continuously using Sonos' 'repeat one' functionality. Not available for native notifications. (optional)                                      |

### General Options
| Field           | Type          | Description                                                                                                                                                                                                                                                               |
| --------------- | ------------- |---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------|
| `sonosDeviceIp` | string (IPv4) | As an alternative to automatic device discovery (default), a fixed IP of any Sonos device can be specified as a starting point for device discovery. If a S2 device IP is specified, all S2 devices in the network are discovered. The same applies to a S1 device IP. It |
| `secondarySonosDeviceIp` | string (IPv4) | Works analogously to `sonosDeviceIp`. Allows to discover S1 and S2 devices separately.                                                                                                                                                                                    |

## Native vs. non-native notifications
Native notifications use a functionality of the Sonos speakers, in which a (short) notification is played, whereby the music currently playing is paused or, depending on the device model, continues to play quietly in the background. After the notification, the previous state is restored.
Native notifications are limited in that only MP3 or WAV URIs can be used.

Non-native notification emulate this behavior and also restore the state of the device before the notification. Non-native notifications support any kind of URI Sonos understands.

Sonos S1 (legacy) devices do not support native notifications.

## How non-native playback works
Single tracks (e.g. `spotify:track:…`, other music services, audio files like `.mp3`) are appended to the end of the speaker's queue and played from there, so the Sonos app shows title, artist and cover. While the track plays, shuffle and repeat are turned off. Afterwards the track is removed from the queue, and the previous state is restored: music, position, volume and play mode.

Radio stations and streams are played directly, without the queue.

If you select something else in the Sonos app while the plugin's track is playing, the plugin leaves your choice playing, removes its track from the queue, restores volume and play mode, and turns the switch off. It never stops music you selected yourself.

A speaker in a group leaves it while the plugin's track plays, and the rest of the group keeps playing. Afterwards the speaker rejoins the group. If the speaker was the group coordinator, it hands the group over to another member first, which stays coordinator afterwards. Like in the Sonos app, that member's own queue is replaced by the group's queue.

## Track URIs
Sonos understands a variety of Track URIs. Some examples: 
- `https://myserver.com/some_file.mp3`
- `spotify:track:3dPQuX8Gs42Y7b454ybpMR`
- `x-rincon-mp3radio://http://stream.srg-ssr.ch/drs3/mp3_128.m3u`

ℹ️ To easily figure out the track URIs of played tracks, this plugin logs the metadata (incl. track URI) of any song played on your Sonos system to the debug log.

💡 **Radio stations:** the new Sonos app only shows the station name and logo if the station is played via its music service URI, e.g. `x-sonosapi-stream:tunein:9464?sid=303&flags=8232&sn=2` (TuneIn). With a raw stream URL (`x-rincon-mp3radio://…`) the app shows "No content", although the station plays fine. Start the station once in the Sonos app and copy the `TrackUri` from the debug log.

## 🔗 Links

- [GitHub Repository](https://github.com/Glurz/homebridge-sonos-control)
- [Homebridge Plugin Page](https://www.npmjs.com/package/homebridge-sonos-control)

## 👋 Feedback & Support

If you have questions or issues, create an issue on [GitHub](https://github.com/Glurz/homebridge-sonos-control/issues). Enjoy your Sonos plugin! 🎶

## ☕ Support

If you like this plugin, you can support its development on [Ko-fi](https://ko-fi.com/glurz). Thank you!

## 🙏🏻 Credits

This plugin uses:
-  [svroij](https://sonos-ts.svrooij.io/)'s library to access Sonos from TypeScript.
- The [cron](https://www.npmjs.com/package/cron) library to trigger switches by cron expressions.

This plugin is not affiliated with Sonos.
