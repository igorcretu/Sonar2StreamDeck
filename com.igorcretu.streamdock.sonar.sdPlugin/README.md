# SteelSeries Sonar for StreamDock

Two actions:

| Action | What it does |
|---|---|
| **Sonar Game Device** | Shows the current Sonar output device. Press to cycle (output and mic together). |
| **Sonar Volume** | Dial = channel volume, press = mute. |

Both can show a small always-on-top card ("overlay") when something changes.

## Why the overlay is its own window

SteelSeries GG's native overlay is triggered by in-process Electron IPC, which cannot be reached from
outside GG. `overlay/overlay-host.ps1` is a small WPF window that listens on `127.0.0.1:58471`
(`/show?kind=volume|device&...`). The plugin runs in a browser-like webview with no `child_process`,
so it starts the host through `$websocket.openUrl()` on `overlay/start-overlay-host.vbs`. The host is
single-instance and exits when StreamDock closes.

Set `SONAR_OVERLAY_TRACE=1` before starting the overlay host to log to `%TEMP%\overlay-host-trace.log`.

## Looking for battery levels?

That moved into its own plugin: **Device Battery**
([DeviceBattery2StreamDeck-](https://github.com/igorcretu/DeviceBattery2StreamDeck-)).
