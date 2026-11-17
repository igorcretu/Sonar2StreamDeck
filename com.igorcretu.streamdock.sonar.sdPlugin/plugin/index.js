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

// ── Battery (own host, no GG involved) ─────────────────────────────────
// battery/battery-host.ps1 reads the devices' batteries straight over USB HID (SteelSeries
// headsets/mice) and from Windows' Bluetooth cache, and serves them on a loopback port. Launched
// on demand exactly like the overlay host, and polled with a short cache so every key shares it.
const BATTERY_PORT = 58472;
const BATTERY_TTL_MS = 15000;
const BATTERY_RETRY_MS = 5000;
const BATTERY_POLL_MS = 10000;   // how often the battery key redraws (from the cache; the host polls on its own)

let _battery = { at: 0, devices: [], ok: false };
let _batteryInflight = null;
let _lastBatterySpawn = 0;

function launchBatteryHost() {
    const now = Date.now();
    if (now - _lastBatterySpawn < 10000) return;
    _lastBatterySpawn = now;
    try {
        $websocket.openUrl(new URL('../battery/start-battery-host.vbs', document.location.href).href);
    } catch (e) { /* no location (should not happen in the webview) */ }
}

// Resolves to the device list; on failure keeps serving the last list while the host (re)starts.
function fetchBattery(force) {
    if (!force && Date.now() - _battery.at < BATTERY_TTL_MS) return Promise.resolve(_battery.devices);
    if (_batteryInflight) return _batteryInflight;
    _batteryInflight = fetch(`http://127.0.0.1:${BATTERY_PORT}/battery${force ? '?refresh=1' : ''}`,
        { signal: AbortSignal.timeout(force ? 4500 : 1500) })
        .then(r => r.ok ? r.json() : Promise.reject(new Error(`HTTP ${r.status}`)))
        .then(j => {
            _battery = { at: Date.now(), devices: j.devices || [], ok: true };
            return _battery.devices;
        })
        .catch(() => {
            _battery.ok = false;
            _battery.at = Date.now() - BATTERY_TTL_MS + BATTERY_RETRY_MS;   // retry in BATTERY_RETRY_MS
            launchBatteryHost();
            return _battery.devices;
        })
        .finally(() => { _batteryInflight = null; });
    return _batteryInflight;
}

// For redraws and the overlay: never makes the caller wait long, falls back to the cached list.
function batteryQuick() {
    return Promise.race([fetchBattery(), new Promise(r => setTimeout(() => r(_battery.devices), 400))]);
}

const _normName = s => (s || '').toLowerCase().replace(/steelseries|[^a-z0-9]+/g, ' ').trim();

// Battery entry for a Sonar output device: by name ("Headphones (Arctis Nova 7)" ↔ "SteelSeries
// Arctis Nova 7"), else the only headset the host knows when the device is a headphones type.
function findBatteryFor(deviceName, deviceType, devices) {
    const usable = (devices || []).filter(d => d.percent >= 0);
    const n = _normName(cleanName(deviceName || ''));
    if (n) {
        const byName = usable.find(d => {
            const b = _normName(d.name);
            return b && (b.includes(n) || n.includes(b));
        });
        if (byName) return byName;
    }
    if (deviceType === 'headphones') {
        const headsets = usable.filter(d => d.kind === 'headset' && d.via !== 'Bluetooth' && d.connected);
        if (headsets.length === 1) return headsets[0];
    }
    return null;
}

const batteryColor = (b) => (!b || b.stale || b.connected === false) ? '#94a3b8'
    : b.percent < 20 ? '#ef4444' : b.percent < 40 ? '#f59e0b' : '#22c55e';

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

// Battery cell glyph: outline + terminal nub + fill proportional to pct.
function drawCell(ctx, x, y, w, h, pct, color) {
    ctx.save();
    ctx.strokeStyle = color; ctx.lineWidth = 2;
    rrect(ctx, x, y, w - 4, h, 3.5);
    ctx.stroke();
    ctx.fillStyle = color;
    ctx.fillRect(x + w - 3, y + h / 2 - 3, 3, 6);
    const inner = Math.max(0, Math.min(100, pct)) / 100 * (w - 4 - 6);
    if (inner > 0) { rrect(ctx, x + 3, y + 3, Math.max(2, inner), h - 6, 1.5); ctx.fill(); }
    ctx.restore();
}

function drawBolt(ctx, cx, cy, s, color) {
    ctx.save();
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.moveTo(cx + 0.15 * s, cy - 0.5 * s);
    ctx.lineTo(cx - 0.3 * s, cy + 0.08 * s);
    ctx.lineTo(cx - 0.02 * s, cy + 0.08 * s);
    ctx.lineTo(cx - 0.15 * s, cy + 0.5 * s);
    ctx.lineTo(cx + 0.3 * s, cy - 0.08 * s);
    ctx.lineTo(cx + 0.02 * s, cy - 0.08 * s);
    ctx.closePath();
    ctx.fill();
    ctx.restore();
}

// Compact "cell + 55%" badge, centred on cx with its top at y.
function drawBatteryPill(ctx, cx, y, b) {
    const color = batteryColor(b);
    const h = 40;
    ctx.save();
    ctx.globalAlpha = b.stale ? 0.75 : 1;
    // Big number, sized so "100%" still fits the 144 px key; the pill grows to the text.
    const text = `${b.percent}%`;
    ctx.font = `bold ${b.percent >= 100 ? 27 : 31}px sans-serif`;
    const textW = ctx.measureText(text).width;
    const cellW = 28, gap = 7, pad = 9, boltW = b.charging ? 16 : 0;
    const w = Math.min(140, pad + cellW + gap + textW + boltW + pad);
    const x = cx - w / 2;
    ctx.fillStyle = 'rgba(8,12,24,0.80)';
    rrect(ctx, x, y, w, h, 12);
    ctx.fill();
    drawCell(ctx, x + pad, y + h / 2 - 8, cellW, 16, b.percent, color);
    ctx.fillStyle = '#ffffff';
    ctx.textAlign = 'left';
    ctx.fillText(text, x + pad + cellW + gap, y + h / 2 + 10);
    if (b.charging) drawBolt(ctx, x + w - pad - 5, y + h / 2, 20, '#60a5fa');
    ctx.restore();
}

function drawKindGlyph(ctx, kind, x, y, color) {
    ctx.save();
    ctx.translate(x, y);
    ctx.strokeStyle = color; ctx.fillStyle = color; ctx.lineWidth = 2; ctx.lineCap = 'round';
    if (kind === 'headset') {
        ctx.beginPath(); ctx.arc(12, 13, 8, Math.PI, 2 * Math.PI); ctx.stroke();
        rrect(ctx, 2, 12, 5, 9, 2); ctx.fill();
        rrect(ctx, 17, 12, 5, 9, 2); ctx.fill();
    } else if (kind === 'mouse') {
        rrect(ctx, 6, 1, 12, 22, 6); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(12, 1); ctx.lineTo(12, 9); ctx.stroke();
    } else if (kind === 'keyboard') {
        rrect(ctx, 1, 5, 22, 14, 3); ctx.stroke();
        for (const [kx, ky, kw] of [[5, 9, 3], [10, 9, 3], [15, 9, 3], [5, 14, 14]]) ctx.fillRect(kx, ky, kw, 2);
    } else {
        rrect(ctx, 3, 7, 17, 10, 2); ctx.stroke();
        ctx.fillRect(21, 10, 2, 4);
    }
    ctx.restore();
}

const shortDeviceName = name => (name || '').replace(/^SteelSeries\s+/i, '').replace(/\s+Wireless$/i, '');
const KIND_ORDER = { headset: 0, mouse: 1, keyboard: 2, gamepad: 3 };

// One ring for a single device, stacked rows for several.
async function makeBatteryImage(items, hostOk) {
    const canvas = document.createElement('canvas');
    canvas.width = 144; canvas.height = 144;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#0a0e1a';
    ctx.fillRect(0, 0, 144, 144);
    ctx.textAlign = 'center';

    if (!items.length) {
        ctx.fillStyle = 'rgba(255,255,255,0.45)';
        ctx.font = 'bold 19px sans-serif';
        ctx.fillText('BATTERY', 72, 66);
        ctx.fillStyle = hostOk ? '#94a3b8' : '#f59e0b';
        ctx.font = '15px sans-serif';
        ctx.fillText(hostOk ? 'no devices' : 'starting…', 72, 90);
        return canvas.toDataURL();
    }

    if (items.length === 1) {
        const b = items[0], color = batteryColor(b);
        const cx = 72, cy = 88, R = 40;
        const START = 2 * Math.PI / 3, SWEEP = 5 * Math.PI / 3;
        ctx.lineCap = 'round';
        ctx.beginPath(); ctx.arc(cx, cy, R, START, START + SWEEP);
        ctx.strokeStyle = 'rgba(255,255,255,0.10)'; ctx.lineWidth = 9; ctx.stroke();
        if (b.percent > 0) {
            const end = START + Math.min(100, b.percent) / 100 * SWEEP;
            ctx.beginPath(); ctx.arc(cx, cy, R, START, end);
            ctx.strokeStyle = color + '30'; ctx.lineWidth = 16; ctx.stroke();
            ctx.beginPath(); ctx.arc(cx, cy, R, START, end);
            ctx.strokeStyle = color; ctx.lineWidth = 9; ctx.stroke();
        }
        ctx.globalAlpha = b.stale ? 0.75 : 1;
        ctx.fillStyle = '#ffffff';
        ctx.font = `bold ${b.percent >= 100 ? 32 : 38}px sans-serif`;
        ctx.fillText(`${b.percent}`, cx - (b.charging ? 6 : 0), cy + 12);
        ctx.fillStyle = 'rgba(255,255,255,0.5)';
        ctx.font = 'bold 12px sans-serif';
        ctx.fillText('%', cx - (b.charging ? 6 : 0), cy + 28);
        ctx.globalAlpha = 1;
        if (b.charging) drawBolt(ctx, cx + 35, cy + 2, 22, '#60a5fa');
        let label = shortDeviceName(b.name).toUpperCase();
        let size = 17;
        ctx.font = `bold ${size}px sans-serif`;
        while (ctx.measureText(label).width > 124 && size > 10) ctx.font = `bold ${--size}px sans-serif`;
        const lw = ctx.measureText(label).width + 20;
        ctx.fillStyle = color + '50';
        rrect(ctx, 72 - lw / 2, 7, lw, size + 14, 7);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.fillText(label, 72, 7 + size + 4);
        return canvas.toDataURL();
    }

    const rows = items.slice(0, 4);
    const rowH = Math.floor(136 / rows.length);
    const big = rows.length <= 2;
    rows.forEach((b, i) => {
        const color = batteryColor(b);
        const cy = 4 + rowH * i + rowH / 2;
        ctx.globalAlpha = b.stale ? 0.6 : 1;
        drawKindGlyph(ctx, b.kind, 6, cy - 12, color);
        // Big number on the right; the bar takes whatever room is left between the icon and the number.
        const numSize = big ? (b.percent >= 100 ? 31 : 38) : (b.percent >= 100 ? 21 : 26);
        const pctSize = big ? 16 : 12;
        ctx.font = `bold ${pctSize}px sans-serif`;
        const pctW = ctx.measureText('%').width;
        ctx.font = `bold ${numSize}px sans-serif`;
        const numW = ctx.measureText(`${b.percent}`).width;
        const numRight = 141 - pctW;
        const bx = 34, bh = big ? 12 : 10;
        const bw = Math.max(14, numRight - numW - 6 - bx);
        ctx.fillStyle = 'rgba(255,255,255,0.10)';
        rrect(ctx, bx, cy - bh / 2, bw, bh, bh / 2); ctx.fill();
        if (b.percent > 0) {
            ctx.fillStyle = color;
            rrect(ctx, bx, cy - bh / 2, Math.max(bh, bw * Math.min(100, b.percent) / 100), bh, bh / 2); ctx.fill();
        }
        ctx.fillStyle = '#ffffff';
        ctx.textAlign = 'right';
        ctx.fillText(`${b.percent}`, numRight, cy + numSize * 0.36);
        ctx.fillStyle = 'rgba(255,255,255,0.5)';
        ctx.font = `bold ${pctSize}px sans-serif`;
        ctx.fillText('%', 141, cy + numSize * 0.36);
        if (b.charging) drawBolt(ctx, bx + bw - 5, cy - bh / 2 - 8, 14, '#60a5fa');
        ctx.globalAlpha = 1;
    });
    return canvas.toDataURL();
}

async function makeDeviceImage(channelKey, channelLabel, deviceType, isOff, iconDataUrl, battery) {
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
    // Guessed/classified built-in icons are small glyphs – center them (smaller and raised when a
    // battery badge needs the bottom strip).
    const hasBattery = !!battery && battery.percent >= 0;
    const src = iconDataUrl || `icons/${deviceType || 'speaker'}.png`;
    await new Promise(resolve => {
        const img = new Image();
        img.onload = () => {
            if (iconDataUrl) {
                ctx.drawImage(img, 0, 0, 144, 144);
            } else if (hasBattery) {
                ctx.drawImage(img, 34, 6, 76, 76);
            } else {
                ctx.drawImage(img, 20, 20, 104, 104);
            }
            resolve();
        };
        img.onerror = resolve;
        img.src = src;
    });

    if (hasBattery) drawBatteryPill(ctx, 72, 96, battery);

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
        default: { channels: ['game'], excludedDeviceIds: [], overlayEnabled: true, deviceTypes: {}, showBattery: true },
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
                const battery = settings.showBattery === false ? null
                    : findBatteryFor(currentDevice?.friendlyName, deviceType, await batteryQuick());
                sendImage(context, await makeDeviceImage(primaryCh, label, deviceType, false, iconDataUrl, battery));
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
                    const battery = findBatteryFor(next.friendlyName, deviceType, await batteryQuick());
                    showOverlay({
                        kind: 'device',
                        label: `${CHANNEL_LABELS[primaryCh] || primaryCh} Device`,
                        deviceName: next.friendlyName,
                        micName: nextMic ? nextMic.friendlyName : undefined,
                        icon: deviceType,
                        color: CHANNEL_COLORS[primaryCh] || '#3b82f6',
                        battery: battery ? battery.percent : undefined,
                        charging: battery && battery.charging ? true : undefined,
                        batteryStale: battery && (battery.stale || battery.connected === false) ? true : undefined,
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

    // ── Device battery readout ─────────────────────────────────────────
    battery: new Action({
        default: { devices: [] },
        _state: {},

        async _willAppear({ context }) {
            this._state[context] = this._state[context] || {};
            await this.refreshDisplay(context, true);
            // The button may have been removed while the first refresh was in flight.
            if (this._state[context]) this._state[context].timer = setInterval(() => this.refreshDisplay(context), BATTERY_POLL_MS);
        },

        _willDisappear({ context }) {
            clearInterval(this._state[context]?.timer);
            delete this._state[context];
        },

        didReceiveSettings({ context, payload }) {
            this.data[context] = Object.assign({ ...this.default }, payload?.settings || {});
            this.refreshDisplay(context);
        },

        // Press = read the devices right now (a sleeping mouse is nudged awake by the query).
        keyUp({ context }) { this.refreshDisplay(context, true); },

        // PI asks for the device list to offer as choices
        async sendToPlugin({ action, context, payload }) {
            if (payload?.event !== 'getBatteryDevices') return;
            const devices = await fetchBattery(true);
            $websocket.sendToPropertyInspector(action, context, {
                batteryDevices: devices.map(d => ({ key: d.key, name: d.name, kind: d.kind, via: d.via, connected: d.connected, stale: d.stale })),
            });
        },

        // Chosen devices (any state) or, with no choice made, every device that is currently there.
        _pick(settings, devices) {
            const keys = settings.devices || [];
            const list = keys.length
                ? devices.filter(d => keys.includes(d.key) && d.percent >= 0)
                : devices.filter(d => d.percent >= 0 && d.connected && !(d.via === 'Bluetooth' && d.stale));
            return list.sort((a, b) => (KIND_ORDER[a.kind] ?? 9) - (KIND_ORDER[b.kind] ?? 9));
        },

        async refreshDisplay(context, force) {
            const devices = await fetchBattery(force);
            if (!this._state[context]) return;
            const settings = this.data[context] || {};
            sendImage(context, await makeBatteryImage(this._pick(settings, devices), _battery.ok));
            $websocket.setTitle(context, '');
        },
    }),
};
