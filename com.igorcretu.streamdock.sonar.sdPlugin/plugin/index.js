const POLL_MS = 1000;
const CORE_PROPS_PATH = 'C:\\ProgramData\\SteelSeries\\GG\\coreProps.json';

const CHANNEL_LABELS = {
    master: 'Master',
    game: 'Game',
    chatRender: 'Chat',
    media: 'Media',
    aux: 'Aux',
    chatCapture: 'Mic',
};

// volumeSettings API uses 'chatRender'/'chatCapture'; classicRedirections API uses 'chat'/'mic'
const REDIR_CH = { chatRender: 'chat', chatCapture: 'mic' };
const toRedirCh = ch => REDIR_CH[ch] || ch;

// ── Shared Sonar URL cache ─────────────────────────────────────────────

let _sonarBaseUrl = null;
let _ggLastLaunchTime = 0;

function tryLaunchSteelSeriesGG() {
    const now = Date.now();
    if (now - _ggLastLaunchTime < 30000) return;
    _ggLastLaunchTime = now;
    $websocket.openUrl('file:///C:/Program%20Files/SteelSeries/GG/SteelSeriesGGEZ.exe');
}

let _discoverInflight = null;
let _discoverBackoffUntil = 0;

async function getSonarBaseUrl() {
    if (_sonarBaseUrl) return _sonarBaseUrl;
    // Every key polls this each second: share one discovery attempt between them and back off
    // briefly after a failure (GG not running), instead of stacking up HTTPS requests.
    if (Date.now() < _discoverBackoffUntil) return null;
    if (!_discoverInflight) {
        // Hard cap: never block longer than 5 s total
        _discoverInflight = Promise.race([_discoverSonarUrl(), new Promise(r => setTimeout(() => r(null), 5000))])
            .then(url => {
                if (!url) _discoverBackoffUntil = Date.now() + 3000;
                return url;
            })
            .finally(() => { _discoverInflight = null; });
    }
    return _discoverInflight;
}

async function _discoverSonarUrl() {
    let ggAddr = '127.0.0.1:6327';

    if (typeof require !== 'undefined') {
        try {
            const fs = require('fs');
            const props = JSON.parse(fs.readFileSync(CORE_PROPS_PATH, 'utf8'));
            ggAddr = props.ggEncryptedAddress || ggAddr;
            const address = await new Promise((resolve, reject) => {
                const https = require('https');
                const req = https.get(`https://${ggAddr}/subApps`, { rejectUnauthorized: false }, res => {
                    let raw = '';
                    res.on('data', c => raw += c);
                    res.on('end', () => {
                        try { resolve(JSON.parse(raw)?.subApps?.sonar?.metadata?.webServerAddress || ''); }
                        catch (e) { reject(e); }
                    });
                });
                req.on('error', reject);
                req.setTimeout(3000, () => { req.destroy(); reject(new Error('timeout')); });
            });
            if (address) { _sonarBaseUrl = address.replace(/\/$/, ''); return _sonarBaseUrl; }
        } catch (e) { /* require path not available in renderer */ }
    }

    try {
        const resp = await fetch(`https://${ggAddr}/subApps`, { signal: AbortSignal.timeout(3000) });
        if (resp.ok) {
            const address = (await resp.json())?.subApps?.sonar?.metadata?.webServerAddress;
            if (address) { _sonarBaseUrl = address.replace(/\/$/, ''); return _sonarBaseUrl; }
        }
    } catch (e) { /* GG not running */ }

    return null;
}

// ── Sonar HTTP helper (bypasses browser CORS for PUT/POST) ────────────

function sonarRequest(url, method) {
    return new Promise((resolve, reject) => {
        try {
            const http = require('http');
            const parsed = new URL(url);
            const req = http.request({
                hostname: parsed.hostname,
                port: parseInt(parsed.port),
                path: parsed.pathname,
                method: method || 'GET',
            }, res => {
                let raw = '';
                res.on('data', c => raw += c);
                res.on('end', () => resolve({
                    ok: res.statusCode >= 200 && res.statusCode < 300,
                    status: res.statusCode,
                    json: () => { try { return Promise.resolve(JSON.parse(raw)); } catch(e) { return Promise.reject(e); } },
                }));
            });
            req.on('error', reject);
            req.setTimeout(5000, () => { req.destroy(); reject(new Error('sonar timeout')); });
            req.end();
        } catch (e) {
            // require not available — fall back to fetch
            fetch(url, { method: method || 'GET' }).then(resolve).catch(reject);
        }
    });
}

// ── Overlay notification (own window, not Sonar's) ─────────────────────
// GG's native overlay is triggered by in-process Electron IPC internal to
// SteelSeries GG — unreachable from outside, hardware shortcuts included
// only because GG's own hotkey handler lives in that same process. Instead
// we drive our own always-on-top card via overlay/overlay-host.ps1, a small
// persistent WPF window. This plugin runs in a browser-like webview (unlike
// the Node.js-process Legion plugin), so it's reached over plain local HTTP
// — the same way sonarRequest() already talks to Sonar's own local API —
// rather than a named pipe, which isn't reachable from here at all.
const OVERLAY_PORT = 58471;

function getOverlayLauncherUrl() {
    try {
        return new URL('../overlay/start-overlay-host.vbs', document.location.href).href;
    } catch (e) {
        return null;
    }
}

function sendOverlayRaw(payload) {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(payload)) {
        if (v !== undefined && v !== null) params.set(k, String(v));
    }
    return fetch(`http://127.0.0.1:${OVERLAY_PORT}/show?${params.toString()}`, { signal: AbortSignal.timeout(800) })
        .then(r => r.ok)
        .catch(() => false);
}

let _lastOverlaySpawnAttempt = 0;

async function showOverlay(payload) {
    const ok = await sendOverlayRaw(payload);
    if (ok) return;

    // Host not running (first use this session, or it crashed) — relaunch it via
    // $websocket.openUrl (StreamDock ShellExecutes it, same as SteelSeriesGGEZ.exe
    // above; this webview has no child_process access) and retry shortly after.
    const now = Date.now();
    if (now - _lastOverlaySpawnAttempt > 5000) {
        _lastOverlaySpawnAttempt = now;
        const launcherUrl = getOverlayLauncherUrl();
        if (launcherUrl) $websocket.openUrl(launcherUrl);
    }
    setTimeout(() => sendOverlayRaw(payload), 1500);
}

// ── Canvas helpers ─────────────────────────────────────────────────────

const BG_SRC = 'icons/blank-bg.jpg';
let _bgImage = null;

function loadBg() {
    if (_bgImage) return Promise.resolve(_bgImage);
    return new Promise(resolve => {
        const img = new Image();
        img.onload = () => { _bgImage = img; resolve(img); };
        img.onerror = () => resolve(null);
        img.src = BG_SRC;
    });
}

const CHANNEL_COLORS = {
    master: '#94a3b8',
    game: '#3b82f6',
    chatRender: '#22c55e',
    media: '#a855f7',
    aux: '#f97316',
    chatCapture: '#ec4899',
};

function rrect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.arcTo(x + w, y, x + w, y + r, r);
    ctx.lineTo(x + w, y + h - r);
    ctx.arcTo(x + w, y + h, x + w - r, y + h, r);
    ctx.lineTo(x + r, y + h);
    ctx.arcTo(x, y + h, x, y + h - r, r);
    ctx.lineTo(x, y + r);
    ctx.arcTo(x, y, x + r, y, r);
    ctx.closePath();
}

function sendImage(context, dataUrl) {
    $websocket.send(JSON.stringify({
        event: 'setImage', context,
        payload: { target: 0, image: dataUrl }
    }));
}

async function makeDeviceImage(channelKey, channelLabel, deviceType, isOff, iconDataUrl) {
    const canvas = document.createElement('canvas');
    canvas.width = 144; canvas.height = 144;
    const ctx = canvas.getContext('2d');

    const bg = await loadBg();
    if (bg) {
        ctx.drawImage(bg, 0, 0, 144, 144);
    } else {
        ctx.fillStyle = '#0a0e1a';
        ctx.fillRect(0, 0, 144, 144);
    }

    if (isOff) {
        ctx.textAlign = 'center';
        ctx.fillStyle = 'rgba(255,255,255,0.45)';
        ctx.font = 'bold 19px sans-serif';
        ctx.fillText('SONAR', 72, 66);
        ctx.fillStyle = '#ef4444';
        ctx.font = '15px sans-serif';
        ctx.fillText('offline', 72, 90);
        return canvas.toDataURL();
    }

    // Custom icons are full-button images – draw at full size.
    // Guessed/classified built-in icons are small glyphs – center them.
    const src = iconDataUrl || `icons/${deviceType || 'speaker'}.png`;
    await new Promise(resolve => {
        const img = new Image();
        img.onload = () => {
            if (iconDataUrl) {
                ctx.drawImage(img, 0, 0, 144, 144);
            } else {
                ctx.drawImage(img, 20, 20, 104, 104);
            }
            resolve();
        };
        img.onerror = resolve;
        img.src = src;
    });

    return canvas.toDataURL();
}

async function makeVolumeImage(channelKey, channelLabel, volumePct, muted) {
    const canvas = document.createElement('canvas');
    canvas.width = 144; canvas.height = 144;
    const ctx = canvas.getContext('2d');

    ctx.fillStyle = '#0a0e1a';
    ctx.fillRect(0, 0, 144, 144);

    const color = muted ? '#ef4444' : (CHANNEL_COLORS[channelKey] || '#3b82f6');

    // Circular arc dial – 7 o'clock → 5 o'clock clockwise (300°)
    const cx = 72, cy = 88, R = 46;
    const START = 2 * Math.PI / 3;   // 7 o'clock in canvas coords
    const SWEEP = 5 * Math.PI / 3;   // 300°

    // Track
    ctx.beginPath();
    ctx.arc(cx, cy, R, START, START + SWEEP);
    ctx.strokeStyle = 'rgba(255,255,255,0.10)';
    ctx.lineWidth = 9;
    ctx.lineCap = 'round';
    ctx.stroke();

    // Glow + fill
    const fillEnd = START + (Math.min(100, Math.max(0, volumePct)) / 100) * SWEEP;
    const arcEnd = muted ? START + SWEEP : fillEnd;
    if (volumePct > 0 || muted) {
        ctx.beginPath();
        ctx.arc(cx, cy, R, START, arcEnd);
        ctx.strokeStyle = color + '30';
        ctx.lineWidth = 17;
        ctx.lineCap = 'round';
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(cx, cy, R, START, arcEnd);
        ctx.strokeStyle = color;
        ctx.lineWidth = 9;
        ctx.lineCap = 'round';
        ctx.stroke();
    }

    // Center text
    ctx.textAlign = 'center';
    if (muted) {
        ctx.fillStyle = '#ef4444';
        ctx.font = 'bold 20px sans-serif';
        ctx.fillText('MUTED', cx, cy + 8);
    } else {
        ctx.fillStyle = '#ffffff';
        ctx.font = `bold ${volumePct >= 100 ? '34' : '40'}px sans-serif`;
        ctx.fillText(`${volumePct}`, cx, cy + 14);
        ctx.fillStyle = 'rgba(255,255,255,0.5)';
        ctx.font = 'bold 13px sans-serif';
        ctx.fillText('%', cx, cy + 30);
    }

    // Channel label pill – top center
    ctx.font = 'bold 19px sans-serif';
    const lbl = channelLabel.toUpperCase();
    const lw = ctx.measureText(lbl).width + 22;
    ctx.fillStyle = color + '50';
    rrect(ctx, 72 - lw / 2, 7, lw, 30, 7);
    ctx.fill();
    ctx.fillStyle = '#ffffff';
    ctx.fillText(lbl, 72, 28);

    return canvas.toDataURL();
}

// ── Shared helpers ─────────────────────────────────────────────────────

// One of 'headphones' | 'laptop' | 'display' | 'speaker' — also the exact
// vector icon names the overlay host draws (overlay/overlay-host.ps1 Set-Icon).
const DEVICE_TYPES = ['headphones', 'laptop', 'display', 'speaker'];

function guessDeviceType(name) {
    const n = (name || '').toLowerCase();
    if (/headset|headphone|arctis|nova|steelseries/.test(n)) return 'headphones';
    if (/realtek|integrated|built.?in|laptop/.test(n)) return 'laptop';
    if (/hdmi|displayport|monitor/.test(n)) return 'display';
    return 'speaker';
}

function cleanName(name) {
    const m = name.match(/\((.+)\)$/);
    if (m) name = m[1].trim();
    for (const noise of ['(R)', '(TM)', 'USB Audio Device', 'Digital Audio']) {
        name = name.replace(noise, '').trim();
    }
    name = name.replace(/^\d+-\s*/, '').trim();
    return name;
}

// ── Plugin actions ─────────────────────────────────────────────────────

const $plugin = {
    name: 'sonar',

    // ── Game output device cycler ──────────────────────────────────────
    game: new Action({
        default: { channels: ['game'], excludedDeviceIds: [], overlayEnabled: true, deviceTypes: {} },
        _state: {},

        async _willAppear({ context }) {
            this._state[context] = this._state[context] || {};
            await this.refreshDisplay(context);
            // The button may have been removed while the first refresh was in flight.
            if (this._state[context]) this._state[context].timer = setInterval(() => this.refreshDisplay(context), POLL_MS);
        },

        _willDisappear({ context }) {
            clearInterval(this._state[context]?.timer);
            delete this._state[context];
        },

        didReceiveSettings({ context, payload }) {
            this.data[context] = Object.assign({ ...this.default }, payload?.settings || {});
            this.refreshDisplay(context);
        },

        keyUp({ context }) { this.cycleDevice(context); },

        // PI requests the device list to populate icon assignment
        async sendToPlugin({ action, context, payload }) {
            if (payload?.event !== 'getDevices') return;
            const baseUrl = await getSonarBaseUrl();
            if (!baseUrl) return;
            try {
                const resp = await sonarRequest(`${baseUrl}/audioDevices`);
                const devices = await resp.json();
                const outputs = devices
                    .filter(d => d.dataFlow === 'render' && !d.isVad)
                    .map(d => ({ id: d.id, name: cleanName(d.friendlyName) }));
                $websocket.sendToPropertyInspector(action, context, { devices: outputs });
            } catch (e) {
                console.error('[Sonar] sendToPlugin getDevices error:', e.message);
            }
        },

        async refreshDisplay(context) {
            const settings = this.data[context] || {};
            const channels = settings.channels?.length ? settings.channels : ['game'];
            const primaryCh = channels[0];
            const label = CHANNEL_LABELS[primaryCh] || primaryCh;

            const baseUrl = await getSonarBaseUrl();
            if (!baseUrl) {
                sendImage(context, await makeDeviceImage(primaryCh, label, '', true));
                $websocket.setTitle(context, '');
                return;
            }
            try {
                const [devResp, redirResp] = await Promise.all([
                    sonarRequest(`${baseUrl}/audioDevices`),
                    sonarRequest(`${baseUrl}/classicRedirections`),
                ]);
                if (!devResp.ok || !redirResp.ok) throw new Error('bad response');

                const devices = await devResp.json();
                const redirections = await redirResp.json();
                const realOutputs = devices.filter(d => d.dataFlow === 'render' && !d.isVad);
                const realCaptures = devices.filter(d => d.dataFlow === 'capture' && !d.isVad);
                const currentId = redirections.find(r => r.id === toRedirCh(primaryCh))?.deviceId;
                const currentMicId = redirections.find(r => r.id === 'mic')?.deviceId;

                const excludedIds = settings.excludedDeviceIds || [];
                const cycleOutputs = excludedIds.length
                    ? realOutputs.filter(d => !excludedIds.includes(d.id))
                    : realOutputs;

                if (!this._state[context]) return;   // button removed while the requests were in flight
                this._state[context] = {
                    ...this._state[context],
                    devices: cycleOutputs.length ? cycleOutputs : realOutputs,
                    currentDeviceId: currentId,
                    captureDevices: realCaptures,
                    currentMicDeviceId: currentMicId,
                };

                const iconDataUrl = settings.deviceIcons?.[currentId];
                const currentDevice = realOutputs.find(d => d.id === currentId);
                const deviceType = settings.deviceTypes?.[currentId] || guessDeviceType(currentDevice?.friendlyName);
                sendImage(context, await makeDeviceImage(primaryCh, label, deviceType, false, iconDataUrl));
                $websocket.setTitle(context, '');
            } catch (e) {
                _sonarBaseUrl = null; // always re-discover on any failure
                sendImage(context, await makeDeviceImage(primaryCh, label, '', true));
                $websocket.setTitle(context, '');
            }
        },

        async cycleDevice(context) {
            const baseUrl = await getSonarBaseUrl();
            if (!baseUrl) { tryLaunchSteelSeriesGG(); return; }

            const settings = this.data[context] || {};
            const channels = settings.channels?.length ? settings.channels : ['game'];
            const primaryCh = channels[0];

            let { devices, currentDeviceId, captureDevices, currentMicDeviceId } = this._state[context] || {};
            if (!devices?.length) { await this.refreshDisplay(context); return; }

            const idx = devices.findIndex(d => d.id === currentDeviceId);
            const next = devices[(idx + 1) % devices.length];

            const puts = channels.map(ch =>
                sonarRequest(`${baseUrl}/classicRedirections/${toRedirCh(ch)}/deviceId/${next.id}`, 'PUT')
            );

            // Also cycle microphone capture device in lockstep
            let nextMic = null;
            if (captureDevices?.length) {
                const micIdx = captureDevices.findIndex(d => d.id === currentMicDeviceId);
                nextMic = captureDevices[(micIdx + 1) % captureDevices.length];
                puts.push(sonarRequest(`${baseUrl}/classicRedirections/mic/deviceId/${nextMic.id}`, 'PUT'));
            }

            const results = await Promise.allSettled(puts);
            const anyOk = results.some(r => r.status === 'fulfilled' && r.value?.ok);
            if (anyOk) {
                if (!this._state[context]) return;
                this._state[context].currentDeviceId = next.id;
                if (nextMic) this._state[context].currentMicDeviceId = nextMic.id;
                if (settings.overlayEnabled !== false) {
                    const deviceType = settings.deviceTypes?.[next.id] || guessDeviceType(next.friendlyName);
                    showOverlay({
                        kind: 'device',
                        label: `${CHANNEL_LABELS[primaryCh] || primaryCh} Device`,
                        deviceName: next.friendlyName,
                        micName: nextMic ? nextMic.friendlyName : undefined,
                        icon: deviceType,
                        color: CHANNEL_COLORS[primaryCh] || '#3b82f6',
                    });
                }
                await this.refreshDisplay(context);
            } else {
                $websocket.showAlert(context);
            }
        },
    }),

    // ── Channel volume dial ────────────────────────────────────────────
    volume: new Action({
        default: { channel: 'game', step: 3, overlayEnabled: true },
        _state: {},

        async _willAppear({ context }) {
            this._state[context] = this._state[context] || {};
            await this.refreshDisplay(context);
            // The button may have been removed while the first refresh was in flight.
            if (this._state[context]) this._state[context].timer = setInterval(() => this.refreshDisplay(context), POLL_MS);
        },

        _willDisappear({ context }) {
            clearInterval(this._state[context]?.timer);
            delete this._state[context];
        },

        didReceiveSettings({ context, payload }) {
            this.data[context] = Object.assign({ ...this.default }, payload?.settings || {});
            this.refreshDisplay(context);
        },

        keyUp({ context }) { this.toggleMute(context); },

        dialDown({ context }) { this.toggleMute(context); },

        async dialRotate({ context, payload }) {
            const ticks = payload?.ticks ?? 0;
            if (!ticks) return;

            const settings = this.data[context] || {};
            const channels = this._getChannels(settings);
            const step = (Number(settings.step) || 3) / 100;
            const baseUrl = await getSonarBaseUrl();
            if (!baseUrl) return;
            const state = this._state[context];
            if (!state) return;   // button removed while discovering Sonar

            const primaryCh = channels[0];
            // Ticks arrive faster than a PUT round-trip, so build on the level of the previous tick
            // (stored right away, before the request) instead of the last polled one.
            const previousVol = state.volume ?? 0.5;
            const currentMuted = state.muted ?? false;
            // Round to 4 decimal places to avoid floating-point noise in the URL
            const newVol = Math.round(Math.min(1, Math.max(0, previousVol + ticks * step)) * 10000) / 10000;
            state.volume = newVol;
            state.lastWrite = Date.now();

            const results = await Promise.allSettled(channels.map(ch =>
                sonarRequest(`${baseUrl}/volumeSettings/classic/${ch}/Volume/${newVol}`, 'PUT')
            ));
            results.forEach((r, i) => {
                if (r.status === 'rejected') console.error(`[Sonar] PUT volume ${channels[i]} threw:`, r.reason?.message);
                else if (!r.value?.ok) console.error(`[Sonar] PUT volume ${channels[i]} failed: HTTP ${r.value?.status}`);
            });
            if (results.some(r => r.status === 'fulfilled' && r.value?.ok)) {
                if (!this._state[context]) return;
                const label = this._getLabel(settings);
                sendImage(context, await makeVolumeImage(primaryCh, label, Math.round(newVol * 100), currentMuted));
                $websocket.setTitle(context, '');
                if (settings.overlayEnabled !== false) {
                    showOverlay({
                        kind: 'volume',
                        label,
                        value: Math.round(newVol * 100),
                        muted: currentMuted,
                        color: CHANNEL_COLORS[primaryCh] || '#3b82f6',
                    });
                }
            }
        },

        async toggleMute(context) {
            const settings = this.data[context] || {};
            const channels = this._getChannels(settings);
            const baseUrl = await getSonarBaseUrl();
            if (!baseUrl) { tryLaunchSteelSeriesGG(); return; }

            const currentVol = this._state[context]?.volume ?? 0.5;
            const newMuted = !(this._state[context]?.muted ?? false);

            const muteResults = await Promise.allSettled(channels.map(ch =>
                sonarRequest(`${baseUrl}/volumeSettings/classic/${ch}/Mute/${newMuted}`, 'PUT')
            ));
            muteResults.forEach((r, i) => {
                if (r.status === 'rejected') console.error(`[Sonar] PUT mute ${channels[i]} threw:`, r.reason?.message);
                else if (!r.value?.ok) console.error(`[Sonar] PUT mute ${channels[i]} failed: HTTP ${r.value?.status}`);
            });
            if (muteResults.some(r => r.status === 'fulfilled' && r.value?.ok)) {
                if (!this._state[context]) return;
                this._state[context].muted = newMuted;
                const label = this._getLabel(settings);
                sendImage(context, await makeVolumeImage(channels[0], label, Math.round(currentVol * 100), newMuted));
                $websocket.setTitle(context, '');
                if (settings.overlayEnabled !== false) {
                    showOverlay({
                        kind: 'volume',
                        label,
                        value: Math.round(currentVol * 100),
                        muted: newMuted,
                        color: CHANNEL_COLORS[channels[0]] || '#3b82f6',
                    });
                }
            }
        },

        async refreshDisplay(context) {
            const settings = this.data[context] || {};
            const channels = this._getChannels(settings);
            const label = this._getLabel(settings);
            const primaryCh = channels[0];
            const baseUrl = await getSonarBaseUrl();
            if (!baseUrl) {
                sendImage(context, await makeVolumeImage(primaryCh, label, 0, false));
                $websocket.setTitle(context, '');
                return;
            }
            try {
                const resp = await sonarRequest(`${baseUrl}/volumeSettings/classic`);
                if (!resp.ok) throw new Error('bad response');
                const data = await resp.json();

                // master lives under data.masters.classic; others under data.devices.{ch}.classic
                const ch = primaryCh === 'master'
                    ? data?.masters?.classic
                    : data?.devices?.[primaryCh]?.classic;
                let vol = ch?.volume ?? 0.5;
                const muted = ch?.muted ?? false;

                const state = this._state[context];
                if (!state) return;   // button removed while the request was in flight
                // A level written a moment ago is newer than what this poll may have read.
                if (state.lastWrite && Date.now() - state.lastWrite < 1500) vol = state.volume;
                state.volume = vol;
                state.muted = muted;

                sendImage(context, await makeVolumeImage(primaryCh, label, Math.round(vol * 100), muted));
                $websocket.setTitle(context, '');
            } catch (e) {
                if (e.message?.includes('ECONNREFUSED') || e.message?.includes('fetch')) {
                    _sonarBaseUrl = null;
                }
                sendImage(context, await makeVolumeImage(primaryCh, label, 0, false));
                $websocket.setTitle(context, '');
            }
        },

        // Returns array of channel IDs to control (supports multi-channel)
        _getChannels(settings) {
            if (settings.channels && settings.channels.length > 0) return settings.channels;
            return [settings.channel || 'game'];
        },

        // Label shown on the button — primary channel name or "Multi"
        _getLabel(settings) {
            const channels = this._getChannels(settings);
            if (channels.length === 1) return CHANNEL_LABELS[channels[0]] || channels[0];
            return channels.map(c => CHANNEL_LABELS[c]?.[0] || c[0]).join('+');
        },
    }),

};
