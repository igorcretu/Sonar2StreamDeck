<p align="center">
  <img src="docs/logo.png" width="128" alt="Sonar2StreamDeck logo" />
</p>

<h1 align="center">Sonar2StreamDeck</h1>

<p align="center">
  <b>Your SteelSeries Sonar mixer, on real buttons and dials.</b><br/>
  Swap your output device, nudge a channel's volume or mute it, without ever alt-tabbing into GG.
</p>

<p align="center">
  <img alt="Windows 10/11" src="https://img.shields.io/badge/Windows-10%20%7C%2011-0078D6?logo=windows&logoColor=white" />
  <img alt="StreamDock" src="https://img.shields.io/badge/StreamDock-Ajazz%20%2F%20Mirabox-8b5cf6" />
  <img alt="SteelSeries Sonar" src="https://img.shields.io/badge/SteelSeries-Sonar-f97316" />
  <img alt="No admin rights" src="https://img.shields.io/badge/admin%20rights-not%20needed-22c55e" />
</p>

<p align="center">
  <img src="docs/hero.png" width="760" alt="Sonar2StreamDeck: volume dials for Media, Game and Chat, a muted state, device keys for headphones, speakers, laptop and display, and the on-screen notification cards" />
</p>

---

## ✨ Features

- 🎚️ **Real volume dials.** Rotate to change a Sonar channel's volume, press to mute. Works as a plain button too.
- 🎧 **One-press output switching.** Cycle through your output devices, and drive **Game, Chat, Media and Aux** together so one press retargets your whole setup.
- 🎙️ **Your mic follows your output.** The capture device cycles in lockstep with the playback device.
- 🪟 **A proper on-screen notification.** Switch a device or turn a dial and a small card confirms it. Sonar's own pop-up only reacts to Sonar's own app, so this plugin brings its own.
- 🖼️ **Keys that tell the truth.** The volume arc, the device icon and the offline state are drawn live from the real level and the real device name, not from a static asset.
- 🙈 **Hide what you never use.** Exclude devices from the cycle, give each one a custom icon, or reclassify it when the auto-detected type is wrong.
- 🔌 **No admin rights, no extra software.** Talks to Sonar's local API directly.

---

## 🧩 Actions

### 🔊 Game Device Cycler

One button, every output device you care about, in order.

- Cycles through all of Sonar's available output devices with a single press
- Drives one or several channels at once: any combination of **Game**, **Chat**, **Media**, **Aux**
- **Exclude devices you never use**: toggle any device off in the property inspector and the cycle skips it. Toggle it back on whenever you like.
- Full, untruncated device names in the property inspector, so "Realtek(R) Audio" does not get mangled into something unreadable
- Auto-detected icon per device (headset, laptop / integrated speakers, HDMI / display, or generic speaker), or **classify it yourself**, or upload your **own icon**
- The mic capture device cycles in lockstep with the output
- A notification card confirms what you switched to: device name, and the mic if it changed too

### 🎚️ Volume Knob

A proper hardware volume dial for Sonar.

- Works on any StreamDock dial: rotate to adjust, press to mute / unmute
- Also works as a plain button if you do not have a dial: press to toggle mute
- Configurable step size per tick (1 to 20%)
- Control several channels from one dial, for example Game + Chat together, always in sync
- A live arc on the key face shows the level and turns red the moment you mute
- A notification card tracks the level as you turn the dial and flips to a red **MUTED** state when you mute

<p align="center">
  <img src="docs/screenshot.png" width="520" alt="The keys and the property inspector inside StreamDock" />
  <br/>
  <sub>The keys and the property inspector inside StreamDock</sub>
</p>

---

## 🚀 Installation

**Requirements:** [SteelSeries GG](https://steelseries.com/gg) with **Sonar** installed and running, and the [Ajazz / Mirabox StreamDock](https://www.hotspottek.com/) software.

1. Download or clone this repo.
2. Copy the `com.igorcretu.streamdock.sonar.sdPlugin` folder into your StreamDock plugins directory:

   ```text
   %APPDATA%\HotSpot\StreamDock\plugins\
   ```

3. Restart StreamDock.
4. The **SteelSeries Sonar** category appears in the action list.

> 🔋 **Looking for battery levels?** That lives in its own plugin now:
> [**Device Battery**](https://github.com/igorcretu/DeviceBattery2StreamDeck-).

---

## ⚙️ Configuration

### Game Device Cycler

Open the property inspector for the button:

| Setting | What it does |
|---|---|
| **Channels** | Which Sonar channels get switched when you press the button. All active channels move to the same device together |
| **Overlay** | Turn the notification card off if you would rather not see it for device changes |
| **Device Icons** | Click a thumbnail (or `+ Icon`) to upload a custom image for that device. Click the red **✕** to go back to the auto-detected icon |
| **Exclude** | Drops a device from the cycle. Excluded rows dim so you can see what is active. If you exclude everything, the cycle falls back to the full list instead of getting stuck |
| **Type** | *Auto* guesses the category from the name (headphones, speaker, laptop, display). Override it if the guess is wrong. It drives the notification card's icon and the key art when no custom icon is set |

### Volume Knob

| Setting | What it does |
|---|---|
| **Channels** | Which channels the knob controls. Select more than one to keep them in sync |
| **Step** | How many percent each tick changes the volume (default 3%) |
| **Overlay** | Turn the notification card off if you would rather not see it for volume and mute changes |

---

## 🧠 How it works

```mermaid
flowchart LR
    K["StreamDock key / dial"] <--> P["plugin/index.js<br/>(webview)"]
    P -- "HTTP PUT / GET" --> S["Sonar local API"]
    P -- "HTTP 127.0.0.1:58471" --> O["overlay host<br/>(WPF window)"]
    G["SteelSeries GG<br/>coreProps.json"] -. "discovery" .-> P
```

The plugin talks to **Sonar's local HTTP API**, discovered at startup through SteelSeries GG's `coreProps.json`. The address is cached until something fails, then rediscovered automatically, which is handy if GG restarts. Writes go through Node's `http` module rather than the browser's `fetch`, which sidesteps the CORS restrictions that would otherwise block `PUT` requests to a local API from a webview.

**Key art** (the volume arc, the device icons, the offline state) is composited live on an HTML canvas and pushed to the key as an image, so what you see always reflects the real device names, the real icons and the real current volume.

### Why a custom notification card instead of Sonar's own overlay?

Sonar's native pop-up is wired through Electron IPC inside the SteelSeries GG process. It is not exposed over Sonar's local API at all (hardware shortcuts only trigger it because GG's own hotkey handling lives in that same process). So this plugin drives its own: `overlay/overlay-host.ps1` is a small persistent WPF window that is started lazily on first use (no admin rights), reused for the rest of the session, and **exits by itself when StreamDock closes**. There is only ever one instance, even if the plugin tries to start it twice. The plugin reaches it over a local HTTP port rather than a named pipe because, like the Sonar calls above, the plugin runs in a webview with no `child_process` or `net` access, only `fetch()`.

---

## ⚠️ Known limitation: the card will not show over some fullscreen games

Windows renders true **exclusive fullscreen** by handing the display output directly to the game, bypassing the desktop compositor (DWM), so no ordinary always-on-top window can draw over it. This is not specific to this plugin: Windows' own volume and battery pop-ups, Xbox Game Bar and most third-party overlays hit the same wall. (Discord, Steam and Sonar's native overlay work around it by hooking into the game's graphics pipeline, a much heavier technique this plugin deliberately does not use.)

**The fix that works for most games:** right-click the game's `.exe` (or shortcut) → **Properties → Compatibility** and make sure **"Disable fullscreen optimizations"** is **unchecked**. Most modern games run this way by default, which keeps DWM in the loop so the card (and every other overlay) renders normally. If the game offers a **Borderless** or **Windowed Fullscreen** mode, that works too.

---

## 🩺 Troubleshooting

<details>
<summary><b>The device key says “SONAR offline” (or a volume key shows an empty arc)</b></summary>

The plugin cannot reach Sonar. Make sure SteelSeries GG and Sonar are running. Pressing a key while GG is closed tries to launch it for you (at most once every 30 seconds). Once Sonar is up the keys recover on their own.
</details>

<details>
<summary><b>The notification card does not appear</b></summary>

First check that **Overlay** is ticked in the key's property inspector. If you are in a fullscreen game, see **Known limitation** above.
</details>

<details>
<summary><b>Something is wrong with the overlay window</b></summary>

It is safe to end the `powershell.exe` process running `overlay-host.ps1`. The plugin starts a fresh one the next time it needs it. To get a log, set the environment variable `SONAR_OVERLAY_TRACE=1` before it starts, and read `%TEMP%\overlay-host-trace.log`.
</details>

<details>
<summary><b>The volume dial feels laggy or jumps</b></summary>

Turn the **Step** down in the Volume Knob settings, and make sure only the channels you want are selected. The dial builds on its own previous value, so fast turns stay smooth.
</details>

---

## 🙏 Credits

Built on SteelSeries Sonar's local API. Part of a small family of StreamDock plugins by the same author:
[Device Battery](https://github.com/igorcretu/DeviceBattery2StreamDeck-) and
[LegionPowerMode2StreamDeck](https://github.com/igorcretu/LegionPowerMode2StreamDeck).

## License

MIT
