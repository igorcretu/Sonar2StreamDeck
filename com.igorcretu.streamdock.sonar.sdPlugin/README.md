# SteelSeries Sonar for StreamDock

Three actions:

| Action | What it does |
|---|---|
| **Sonar Game Device** | Shows the current Sonar output device. Press to cycle (output and mic together). Shows the device's battery on the key when it is a wireless headset the battery host knows. |
| **Sonar Volume** | Dial = channel volume, press = mute. |
| **Device Battery** | Battery of your wireless devices: one ring for a single device, stacked rows for several. Press to refresh. |

Both the device and volume actions can show a small always-on-top card ("overlay") when something changes.

## Why the overlay is its own window

SteelSeries GG's native overlay is triggered by in-process Electron IPC, which cannot be reached from
outside GG. `overlay/overlay-host.ps1` is a small WPF window that listens on `127.0.0.1:58471`
(`/show?kind=volume|device&...`). The plugin runs in a browser-like webview with no `child_process`,
so it starts the host through `$websocket.openUrl()` on `overlay/start-overlay-host.vbs`.

## Battery (no GG involved)

`battery/battery-host.ps1` compiles `battery/HidBattery.cs` and serves `http://127.0.0.1:58472/battery`
(`?refresh=1` forces a poll, `/hid` dumps the SteelSeries HID collections). It is started on demand like
the overlay host, is single-instance, and exits when StreamDock closes.

Sources:

* **SteelSeries USB receivers / base stations** (headsets and mice): vendor HID reports sent straight to
  the dongle. Tested here: Arctis Nova 7 (`1038:22A1`), Prime Wireless (`1038:1840`). The rest of the table
  (Arctis 1/7/7+/9/Pro, Nova 3P/5/Pro Wireless, GameBuds, Aerox, Rival) is ported from the references
  below and untested on real hardware.
* **Bluetooth LE devices**: the level Windows caches from the GATT Battery Service (what Settings >
  Bluetooth & devices shows). An idle LE device reports "not connected" but keeps its level; those show
  dimmed as last-known.
* Last-known levels are kept in `%LOCALAPPDATA%\IgorCretu\SonarBattery\last-known.txt`, so a sleeping mouse
  still shows its previous value (dimmed) after a restart.

A mouse only answers while awake; an idle one is treated as connected for two minutes after its last
answer so the key does not flicker.

Not supported: Varmilo keyboards on their 2.4 GHz dongle (`19F5:3247`). The dongle has no standard HID
battery usage and its vendor interface (`FF31:0074`) did not answer the VIA handshake; the protocol would
have to be captured from Varmilo's own software.

### Credits and license

The HID command bytes and reply layouts follow [HeadsetControl](https://github.com/Sapd/HeadsetControl),
[rivalcfg](https://github.com/flozz/rivalcfg) and
[krisgfx9/Wireless-Device-Battery-Monitor](https://github.com/krisgfx9/Wireless-Device-Battery-Monitor),
which is GPL-3.0. `battery/HidBattery.cs` is an independent C# implementation of those protocols, but if
you publish this repository decide deliberately whether it should be GPL-3.0 as well.

## Ports

| Port | Service |
|---|---|
| 58471 | overlay host |
| 58472 | battery host |

Set `SONAR_OVERLAY_TRACE=1` before starting the overlay host to log to `%TEMP%\overlay-host-trace.log`.
