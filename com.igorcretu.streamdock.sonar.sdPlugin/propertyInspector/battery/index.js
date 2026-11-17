const $local = false, $back = false,
    $dom = { main: $('.sdpi-wrapper') };

let _currentSettings = {};
let _devicesRequested = false;

const $propEvent = {
    // action.js passes data.payload here
    didReceiveSettings(data) {
        _currentSettings = data?.settings || {};
        // Our own save echoes back as didReceiveSettings: only ask for the list once.
        if (!_devicesRequested) {
            _devicesRequested = true;
            $websocket.sendToPlugin({ event: 'getBatteryDevices' });
        }
    },
    sendToPropertyInspector(data) {
        if (data?.batteryDevices) {
            document.getElementById('loadingMsg').style.display = 'none';
            renderDeviceList(data.batteryDevices);
        }
    },
    didReceiveGlobalSettings(data) {},
};

function renderDeviceList(devices) {
    const list = document.getElementById('deviceList');
    list.innerHTML = '';
    if (!devices.length) {
        document.getElementById('loadingMsg').textContent = 'No devices found yet. Is the battery host running?';
        document.getElementById('loadingMsg').style.display = 'block';
        return;
    }
    const chosen = _currentSettings.devices || [];

    devices.forEach(dev => {
        const row = document.createElement('label');
        row.className = 'dev-row';

        const box = document.createElement('input');
        box.type = 'checkbox';
        box.checked = chosen.includes(dev.key);
        box.addEventListener('change', () => {
            const keys = new Set(_currentSettings.devices || []);
            if (box.checked) keys.add(dev.key); else keys.delete(dev.key);
            _currentSettings.devices = [...keys];
            $websocket.saveData(_currentSettings);
        });

        const name = document.createElement('span');
        name.className = 'dev-name';
        name.textContent = dev.name;

        const meta = document.createElement('span');
        meta.className = 'dev-meta' + (dev.connected && !dev.stale ? '' : ' idle');
        meta.textContent = dev.via + (dev.connected && !dev.stale ? '' : ' · idle (last known)');

        row.appendChild(box);
        row.appendChild(name);
        row.appendChild(meta);
        list.appendChild(row);
    });
}
