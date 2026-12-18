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

test('BLE MIDI sends ordered packets and restores the selected receiver after a dropped connection', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const serviceId = '03b80e5a-ede8-4b33-a751-6ce34ec4c700';
    const characteristicId = '7772e5db-3868-4112-a1a9-f2669d106bf3';
    const packets = [];
    let attempts = 0;
    let receiverAvailable = true;
    let pickerCalls = 0;
    let characteristics = 0;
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
                if (++attempts === 2 || !receiverAvailable) throw new Error('Receiver out of range');
                this.connected = true;
                return this;
            },
            async getPrimaryService(id) {
                assert.equal(id, serviceId);
                return { getCharacteristic: async (id) => {
                    assert.equal(id, characteristicId);
                    characteristics++;
                    return characteristic;
                } };
            }
        }
    });
    navigator.bluetooth = {
        async requestDevice(options) {
            pickerCalls++;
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
    assert.equal(engine.getSnapshot().selectedPortId, 'ble:receiver');
    await engine.sendCC(40, 127);
    assert.equal(packets.length, 2);

    t.mock.timers.tick(500);
    await new Promise(setImmediate);
    assert.match(engine.logs[0], /reconnect 1\/3 failed: Receiver out of range/);
    t.mock.timers.tick(1500);
    await new Promise(setImmediate);
    assert.equal(engine.getSnapshot().selectedPortId, 'ble:receiver');
    assert.equal(engine.selectedOutput.device, device);
    assert.equal(pickerCalls, 1);
    assert.equal(characteristics, 2);
    assert.match(engine.logs[0], /Reconnected/);
    await engine.sendCC(40, 127);
    assert.deepEqual(packets.slice(2).map((packet) => [...packet.slice(2)]), [[0xb0, 40, 127]]);

    const usbMessages = [];
    const usb = { id: 'usb', name: 'USB MIDI', send: (bytes) => usbMessages.push(bytes) };
    navigator.requestMIDIAccess = async () => ({ outputs: new Map([[usb.id, usb]]) });
    await engine.initMIDI();

    receiverAvailable = false;
    device.gatt.connected = false;
    device.dispatchEvent(new Event('gattserverdisconnected'));
    await engine.sendCC(40, 127);
    assert.deepEqual(usbMessages, [], 'a dropped receiver must not redirect messages to USB');
    for (const delay of [500, 1500, 3000, 10000]) {
        t.mock.timers.tick(delay);
        await new Promise(setImmediate);
    }
    assert.equal(attempts, 6);
    assert.match(engine.logs[0], /still disconnected/);
});

function tapTimeline(t) {
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const sent = [];
    engine.selectedOutput = { send: (bytes) => sent.push(bytes) };
    const sample = (time, mag) => {
        const elapsed = time - now;
        now = time;
        t.mock.timers.tick(elapsed);
        if (mag !== undefined) engine._onMotion({ acceleration: { x: mag, y: 0, z: 0 } });
    };
    return { sent, sample };
}

test('two quick, distinct impacts trigger double tap with single tap disabled', (t) => {
    const { sent, sample } = tapTimeline(t);
    engine.config.tap.enabled = false;
    sample(0, 15);
    sample(20, 2);
    sample(80, 16);
    sample(100, 2);
    sample(500);
    assert.deepEqual(sent, [[0xb0, 40, 127]]);

    sample(600, 15);
    sample(620, 2);
    sample(1100);
    assert.equal(sent.length, 1, 'a lone impact does not send a single tap when disabled');
});

test('a second impact that starts within the window can settle after it', (t) => {
    const { sent, sample } = tapTimeline(t);
    sample(0, 15);
    sample(20, 2);
    sample(440, 16);
    sample(451);
    assert.deepEqual(sent, []);
    sample(465, 2);
    sample(650);
    assert.deepEqual(sent, [[0xb0, 40, 127]]);
});

test('ringing impacts and a sustained wave do not produce a false double tap', (t) => {
    const { sent, sample } = tapTimeline(t);
    sample(0, 15);
    sample(20, 2);
    sample(30, 15);
    sample(50, 2);
    sample(200, 16);
    sample(290, 15);
    sample(340, 13);
    sample(380, 2);
    sample(451);
    assert.deepEqual(sent, [[0xb0, 39, 127]]);
});
