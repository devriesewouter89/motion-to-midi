import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';

const storage = new Map();
globalThis.localStorage = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value)
};
globalThis.document = new EventTarget();
globalThis.window = Object.assign(new EventTarget(), { isSecureContext: true });

let engine;
beforeEach(async () => {
    storage.clear();
    delete navigator.requestMIDIAccess;
    delete navigator.bluetooth;
    delete globalThis.DeviceMotionEvent;
    engine = new (await import('../js/engine.js')).engine.constructor();
});

test('motion starts independently of pending MIDI and reports actual samples', async () => {
    let midiRequested = false;
    navigator.requestMIDIAccess = () => {
        midiRequested = true;
        return new Promise(() => {});
    };
    let permissionRequested = false;
    globalThis.DeviceMotionEvent = {
        requestPermission: async () => {
            permissionRequested = true;
            return 'granted';
        }
    };

    void engine.initMIDI();
    const started = engine.startSensors();
    assert.ok(midiRequested);
    assert.ok(permissionRequested, 'motion permission is requested in the click turn');
    assert.equal(await started, true);

    try {
        assert.equal(engine.getSnapshot().motionReceived, false);
        const samples = [];
        engine.subscribe((type, _, payload) => {
            if (type === 'meter') samples.push(payload.tapMag);
        });
        window.dispatchEvent(Object.assign(new Event('devicemotion'), {
            acceleration: { x: null, y: null, z: null }
        }));
        assert.equal(engine.getSnapshot().motionReceived, false);
        window.dispatchEvent(Object.assign(new Event('devicemotion'), {
            acceleration: { x: 3, y: 4, z: 0 }
        }));
        assert.equal(engine.getSnapshot().motionReceived, true);
        assert.deepEqual(samples, [5]);
    } finally {
        clearInterval(engine.watchdogId);
        window.removeEventListener('devicemotion', engine._onMotion);
        window.removeEventListener('deviceorientation', engine._onOrientation);
    }
});

test('Web MIDI can retry denied access and updates outputs on state changes', async () => {
    const messages = [];
    const output = { id: 'usb', name: null, state: 'connected', send: (bytes) => messages.push(bytes) };
    const access = { outputs: new Map([[output.id, output]]) };
    navigator.requestMIDIAccess = () => Promise.reject(new Error('Permission denied'));
    assert.equal(await engine.initMIDI(), null);
    assert.match(engine.logs[0], /Permission denied/);

    navigator.requestMIDIAccess = () => Promise.resolve(access);
    await engine.initMIDI();
    assert.equal(engine.selectedOutput, output);
    await engine.sendCC(39, 127);
    assert.deepEqual(messages, [[0xb0, 39, 127]]);

    output.state = 'disconnected';
    access.onstatechange();
    assert.deepEqual(engine.getSnapshot().outputs, []);
});

test('BLE MIDI connects without Web MIDI, writes CC packets in order, and removes disconnected outputs', async () => {
    const serviceId = '03b80e5a-ede8-4b33-a751-6ce34ec4c700';
    const characteristicId = '7772e5db-3868-4112-a1a9-f2669d106bf3';
    const packets = [];
    let completeFirstWrite;
    const characteristic = {
        properties: { writeWithoutResponse: true },
        writeValueWithoutResponse(packet) {
            packets.push(packet);
            return packets.length === 1 ? new Promise((resolve) => { completeFirstWrite = resolve; }) : Promise.resolve();
        }
    };
    const device = Object.assign(new EventTarget(), {
        name: 'Test receiver',
        id: 'receiver',
        gatt: {
            async connect() {
                this.connected = true;
                return this;
            },
            async getPrimaryService(id) {
                assert.equal(id, serviceId);
                return { getCharacteristic: async (id) => {
                    assert.equal(id, characteristicId);
                    return characteristic;
                } };
            }
        }
    });
    navigator.bluetooth = {
        async requestDevice(options) {
            assert.deepEqual(options, { filters: [{ services: [serviceId] }] });
            return device;
        }
    };
    await engine.connectBLEMIDI();
    assert.deepEqual(engine.getSnapshot().outputs, [{ id: 'ble:receiver', name: 'Test receiver (BLE)' }]);
    assert.equal(engine.getSnapshot().selectedPortId, 'ble:receiver');

    const first = engine.sendCC(39, 127);
    const second = engine.sendCC(39, 0);
    await Promise.resolve();
    assert.equal(packets.length, 1);
    completeFirstWrite();
    await Promise.all([first, second]);
    assert.deepEqual(packets.map((packet) => [...packet.slice(2)]), [[0xb0, 39, 127], [0xb0, 39, 0]]);
    for (const packet of packets) {
        assert.equal(packet[0] & 0xc0, 0x80);
        assert.equal(packet[1] & 0x80, 0x80);
    }

    device.gatt.connected = false;
    device.dispatchEvent(new Event('gattserverdisconnected'));
    assert.deepEqual(engine.getSnapshot().outputs, []);
    assert.match(engine.logs[0], /disconnected/);
});
