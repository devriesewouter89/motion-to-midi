import { getActiveConfig } from './storage.js';

const SENSOR_ACTIVE_KEY = 'motion_midi_sensors_active_v1';
const BLE_MIDI_SERVICE = '03b80e5a-ede8-4b33-a751-6ce34ec4c700';
const BLE_MIDI_CHARACTERISTIC = '7772e5db-3868-4112-a1a9-f2669d106bf3';
const BLE_RECONNECT_DELAYS = [500, 1500, 3000];
const MIN_DOUBLE_TAP_GAP = 65;

class MotionMidiEngine {
    constructor() {
        const { name, config } = getActiveConfig();
        this.presetName = name;
        this.config = config;

        this.midiAccess = null;
        this.midiInitPromise = null;
        this.outputs = [];
        this.selectedPortId = localStorage.getItem('motion_midi_port_id') || '';
        this.selectedOutput = null;
        this.bleOutput = null;
        this.bleDevice = null;
        this.connectingBLE = false;
        this.bleReconnectTimer = null;

        this.sensorsRunning = false;
        this.motionReceived = false;
        this.lastMotionTime = 0;
        this.sensorStalled = false;
        this.watchdogId = null;

        this.tapArmed = true;
        this.candidateTap = null;
        this.lastHitTime = -Infinity;
        this.pendingTap = null;

        this.shakeHits = [];
        this.lastShakeTime = 0;

        this.isUpsideDown = false;
        this.lastFlipTime = 0;

        this.lastBetaVal = -1;
        this.lastGammaVal = -1;

        this.toggleStates = {};

        this.blackoutActive = false;
        this.blackoutStart = 0;
        this.blackoutSamples = 0;
        this.blackoutMidiCount = 0;
        this.blackoutStalls = 0;
        this.wakeLock = null;

        this.calibrating = false;
        this.calSamples = [];
        this.calTimer = null;

        this.logs = [];
        this.listeners = new Set();

        this._onMotion = this._handleMotion.bind(this);
        this._onOrientation = this._handleOrientation.bind(this);
        this._onVisibility = this._handleVisibility.bind(this);

        document.addEventListener('visibilitychange', this._onVisibility);
    }

    subscribe(fn) {
        this.listeners.add(fn);
        fn('init', this.getSnapshot());
        return () => this.listeners.delete(fn);
    }

    emit(type, payload = {}) {
        const snap = this.getSnapshot();
        for (const fn of this.listeners) {
            fn(type, snap, payload);
        }
    }

    log(msg) {
        const time = new Date().toLocaleTimeString([], { hour12: false, minute: '2-digit', second: '2-digit' });
        this.logs.unshift(`[${time}] ${msg}`);
        if (this.logs.length > 100) this.logs.length = 100;
        this.emit('log', { message: msg });
    }

    reloadConfig() {
        this._clearTapState();
        const { name, config } = getActiveConfig();
        this.presetName = name;
        this.config = config;
        this.emit('config', this.getSnapshot());
    }

    getSnapshot() {
        const sinceLastMs = this.sensorsRunning && this.lastMotionTime > 0
            ? Math.round(performance.now() - this.lastMotionTime)
            : null;
        return {
            presetName: this.presetName,
            config: this.config,
            outputs: this.outputs.map((o) => ({ id: o.id, name: o.name })),
            selectedPortId: this.selectedOutput ? this.selectedOutput.id : this.selectedPortId,
            sensorsRunning: this.sensorsRunning,
            motionReceived: this.motionReceived,
            sensorStalled: this.sensorStalled,
            sinceLastMs,
            blackoutActive: this.blackoutActive,
            calibrating: this.calibrating,
            logs: this.logs
        };
    }

    async initMIDI() {
        if (!window.isSecureContext) {
            this.log('MIDI requires HTTPS. Open the hosted app in your browser.');
            return null;
        }
        if (!navigator.requestMIDIAccess) {
            this.log('Web MIDI is unavailable in this browser. Try Connect BLE MIDI for Bluetooth devices.');
            return null;
        }
        if (this.midiAccess) {
            this.refreshPorts();
            return this.midiAccess;
        }
        if (this.midiInitPromise) {
            return this.midiInitPromise;
        }

        this.midiInitPromise = (async () => {
            try {
                const access = await navigator.requestMIDIAccess({ sysex: false });
                this.midiAccess = access;
                this.midiAccess.onstatechange = () => this.refreshPorts();
                this.refreshPorts();
                return access;
            } catch (err) {
                this.midiAccess = null;
                this.log(`MIDI error: ${err.message}`);
                return null;
            }
        })();

        try {
            return await this.midiInitPromise;
        } finally {
            this.midiInitPromise = null;
        }
    }

    async connectBLEMIDI() {
        if (!window.isSecureContext) {
            this.log('Bluetooth MIDI requires HTTPS. Open the hosted app in your browser.');
            return;
        }
        if (!navigator.bluetooth) {
            this.log('Web Bluetooth is unavailable in this browser. Try Chrome on Android.');
            return;
        }
        if (this.connectingBLE) {
            this.log('A Bluetooth MIDI connection is already in progress.');
            return;
        }

        clearTimeout(this.bleReconnectTimer);
        this.bleReconnectTimer = null;
        this.connectingBLE = true;
        try {
            const device = await navigator.bluetooth.requestDevice({
                filters: [{ services: [BLE_MIDI_SERVICE] }]
            });
            if (this.bleOutput?.device === device && device.gatt.connected) {
                this.selectPort(this.bleOutput.id);
                return;
            }
            await this._openBLEMIDI(device, true);
        } catch (err) {
            this.log(`Bluetooth MIDI connection not completed: ${err.message}`);
        } finally {
            this.connectingBLE = false;
            if (this.bleDevice && !this.bleOutput) this._scheduleBLEReconnect(this.bleDevice);
        }
    }

    async _openBLEMIDI(device, select) {
        let characteristic;
        try {
            const server = await device.gatt.connect();
            const service = await server.getPrimaryService(BLE_MIDI_SERVICE);
            characteristic = await service.getCharacteristic(BLE_MIDI_CHARACTERISTIC);
            if (!characteristic.properties.writeWithoutResponse) {
                throw new Error('The device does not expose a writable BLE MIDI characteristic.');
            }
            if (!server.connected) throw new Error('The receiver disconnected during setup.');
        } catch (err) {
            if (device.gatt?.connected) device.gatt.disconnect();
            throw err;
        }

        const previous = this.bleOutput;
        let pendingWrite = Promise.resolve();
        const output = {
            id: `ble:${device.id}`,
            name: `${device.name || 'MIDI device'} (BLE)`,
            device,
            send: (bytes) => {
                // BLE MIDI prefixes each message with a 13-bit millisecond timestamp.
                const time = Math.floor(performance.now()) & 0x1fff;
                const packet = Uint8Array.of(0x80 | (time >> 7), 0x80 | (time & 0x7f), ...bytes);
                const write = () => {
                    if (this.bleOutput !== output || !device.gatt.connected) {
                        throw new Error('Bluetooth receiver disconnected before sending.');
                    }
                    return characteristic.writeValueWithoutResponse(packet);
                };
                pendingWrite = pendingWrite.then(write, write);
                return pendingWrite;
            }
        };
        device.addEventListener('gattserverdisconnected', () => {
            if (this.bleOutput !== output) return;
            this.bleOutput = null;
            this.refreshPorts();
            this.log(`${output.name} disconnected.`);
            this._scheduleBLEReconnect(device);
        }, { once: true });
        this.bleDevice = device;
        this.bleOutput = output;
        if (select) this.selectedPortId = output.id;
        this.refreshPorts();
        if (previous && previous.device !== device) previous.device.gatt.disconnect();
        this.log(`${select ? 'Connected to' : 'Reconnected to'} ${output.name}.`);
    }

    _scheduleBLEReconnect(device, attempt = 0) {
        if (this.connectingBLE || this.bleReconnectTimer !== null) return;
        this.bleReconnectTimer = setTimeout(async () => {
            this.bleReconnectTimer = null;
            this.connectingBLE = true;
            let failed = false;
            try {
                await this._openBLEMIDI(device, false);
            } catch (err) {
                failed = true;
                this.log(`Bluetooth MIDI reconnect ${attempt + 1}/${BLE_RECONNECT_DELAYS.length} failed: ${err.message}`);
            } finally {
                this.connectingBLE = false;
            }
            if (this.bleOutput) return;
            const nextAttempt = failed ? attempt + 1 : 0;
            if (nextAttempt < BLE_RECONNECT_DELAYS.length) {
                this._scheduleBLEReconnect(device, nextAttempt);
            } else {
                this.log('Bluetooth MIDI is still disconnected. Tap Connect BLE MIDI to try again.');
            }
        }, BLE_RECONNECT_DELAYS[attempt]);
    }

    refreshPorts() {
        this.outputs = this.midiAccess
            ? Array.from(this.midiAccess.outputs.values()).filter((o) => o.state !== 'disconnected')
            : [];
        if (this.bleOutput) this.outputs.push(this.bleOutput);
        let chosen = this.outputs.find((o) => o.id === this.selectedPortId);
        const waitingForBLE = this.bleDevice && this.selectedPortId === `ble:${this.bleDevice.id}`;
        if (!chosen && !waitingForBLE) {
            chosen = this.outputs.find((o) => o.name?.toLowerCase().includes('widi')) || this.outputs[0] || null;
        }
        this.selectedOutput = chosen || null;
        if (!waitingForBLE) this.selectedPortId = chosen ? chosen.id : '';
        if (this.selectedPortId) localStorage.setItem('motion_midi_port_id', this.selectedPortId);
        this.emit('ports', this.getSnapshot());
    }

    selectPort(portId) {
        this.selectedPortId = portId;
        localStorage.setItem('motion_midi_port_id', portId);
        this.selectedOutput = this.outputs.find((o) => o.id === portId) || null;
        this.log(`MIDI output set to: ${this.selectedOutput ? this.selectedOutput.name : 'None'}`);
        this.emit('ports', this.getSnapshot());
    }

    async sendCC(cc, value, tag = 'CC') {
        const ch = Math.max(1, Math.min(16, parseInt(this.config.midiChannel, 10) || 1)) - 1;
        const ccNum = Math.max(0, Math.min(127, parseInt(cc, 10) || 0));
        const val = Math.max(0, Math.min(127, Math.round(value)));
        const output = this.selectedOutput;
        if (output) {
            try {
                if (output === this.bleOutput) {
                    await output.send([0xB0 | ch, ccNum, val]);
                } else {
                    output.send([0xB0 | ch, ccNum, val]);
                }
            } catch (err) {
                this.log(`MIDI send failed (${output.name}): ${err.message}`);
                return;
            }
        }
        if (this.blackoutActive) this.blackoutMidiCount++;
        this.log(`[${tag}] Ch ${ch + 1} | CC #${ccNum} | Val ${val}${output ? '' : ' (no port)'}`);
    }

    triggerGesture(gestureKey, spec, label = gestureKey, detail = '') {
        const cc = spec.cc;
        const mode = spec.mode || 'pulse';
        const tag = detail ? `${label} ${detail}` : label;
        if (mode === 'pulse') {
            this.sendCC(cc, 127, tag);
        } else if (mode === 'toggle') {
            const stateKey = `${gestureKey}_${cc}`;
            this.toggleStates[stateKey] = !this.toggleStates[stateKey];
            this.sendCC(cc, this.toggleStates[stateKey] ? 127 : 0, tag);
        } else if (mode === 'momentary') {
            this.sendCC(cc, 127, tag);
            setTimeout(() => this.sendCC(cc, 0, tag), 80);
        }
    }

    async startSensors({ silent = false } = {}) {
        if (this.sensorsRunning) return true;
        if (!window.isSecureContext) {
            if (!silent) this.log('Motion sensors require HTTPS. Open the hosted app in your browser.');
            return false;
        }
        if (typeof DeviceMotionEvent === 'undefined') {
            if (!silent) this.log('Motion sensors are unavailable in this browser.');
            return false;
        }
        if (typeof DeviceMotionEvent.requestPermission === 'function') {
            try {
                const perm = await DeviceMotionEvent.requestPermission();
                if (perm !== 'granted') {
                    if (!silent) this.log('Motion sensor permission denied.');
                    return false;
                }
            } catch (err) {
                if (!silent) this.log(`Sensor permission error: ${err.message}`);
                return false;
            }
        }
        if (!this.sensorsRunning) {
            this.lastMotionTime = performance.now();
            this._attachListeners();
            this._startWatchdog();
            this.sensorsRunning = true;
            localStorage.setItem(SENSOR_ACTIVE_KEY, '1');
            if (!silent) this.log('Waiting for motion sensor data...');
            this.emit('sensors', this.getSnapshot());
        }
        return true;
    }

    async resumeIfPreviouslyActive() {
        if (localStorage.getItem(SENSOR_ACTIVE_KEY) === '1' && !this.sensorsRunning) {
            if (await this.startSensors({ silent: true })) {
                this.log('Sensors resumed; waiting for motion data.');
            }
        }
    }

    _attachListeners() {
        window.removeEventListener('devicemotion', this._onMotion);
        window.removeEventListener('deviceorientation', this._onOrientation);
        window.addEventListener('devicemotion', this._onMotion);
        window.addEventListener('deviceorientation', this._onOrientation);
    }

    _startWatchdog() {
        if (this.watchdogId) clearInterval(this.watchdogId);
        this.watchdogId = setInterval(() => {
            if (!this.sensorsRunning) return;
            const age = performance.now() - this.lastMotionTime;
            if (this.lastMotionTime > 0 && age > 1500) {
                if (!this.sensorStalled) {
                    this.sensorStalled = true;
                    if (this.blackoutActive) this.blackoutStalls++;
                    this.log(this.motionReceived
                        ? `WARN: Sensor stalled (${Math.round(age)} ms) — re-attaching.`
                        : 'No motion data received. Check that Motion sensors are allowed in your browser site settings.');
                }
                this._attachListeners();
            }
            this.emit('watchdog', this.getSnapshot());
        }, 1500);
    }

    _handleMotion(e) {
        const acc = e.acceleration;
        if (!acc || ![acc.x, acc.y, acc.z].every(Number.isFinite)) return;
        const now = performance.now();
        this.lastMotionTime = now;
        if (!this.motionReceived) {
            this.motionReceived = true;
            this.log('Motion sensor data received.');
        }
        if (this.sensorStalled) {
            this.sensorStalled = false;
            this.log('Sensor stream recovered.');
        }
        if (this.blackoutActive) this.blackoutSamples++;

        const mag = Math.sqrt(acc.x * acc.x + acc.y * acc.y + acc.z * acc.z);
        this.emit('meter', { tapMag: mag });

        if (this.calibrating) {
            this.calSamples.push({ t: now, mag });
            return;
        }

        // 1. Shake detection (rolling peak window)
        const sh = this.config.shake;
        if (sh && sh.enabled) {
            const shThresh = Number(sh.threshold) || 14;
            const shCooldown = Number(sh.cooldownMs) || 600;
            const rollWindow = Math.max(250, Number(sh.minBurstMs) || 550);
            if (mag >= shThresh) {
                const lastPeak = this.shakeHits[this.shakeHits.length - 1] || 0;
                if (now - lastPeak > 70) {
                    this.shakeHits.push(now);
                }
            }
            this.shakeHits = this.shakeHits.filter((t) => (now - t) <= rollWindow);
            if (this.shakeHits.length >= 3 && (now - this.lastShakeTime) > shCooldown) {
                this.shakeHits = [];
                this.lastShakeTime = now;
                this.triggerGesture('shake', sh, 'Shake', `${mag.toFixed(1)}m/s²`);
            }
        }

        this._detectTap(mag, now);
    }

    _detectTap(mag, now) {
        const tap = this.config.tap;
        const dbl = this.config.doubleTap;
        if (!tap.enabled && !dbl.enabled) return;

        const threshold = Number(tap.threshold) || 12;
        const belowLowBand = mag < threshold * 0.55;
        const maxSpike = Number(tap.maxSpikeMs) || 180;
        if (belowLowBand) this.tapArmed = true;

        if (this.candidateTap) {
            const candidate = this.candidateTap;
            if (now - candidate.hitTime > maxSpike || belowLowBand) {
                this.candidateTap = null;
                if (now - candidate.hitTime <= maxSpike) {
                    this._routeTapHit(candidate.hitTime, candidate.peakMag, tap, dbl, maxSpike);
                }
            } else {
                candidate.peakMag = Math.max(candidate.peakMag, mag);
            }
            return;
        }

        const needsRearm = tap.waveFilter || dbl.enabled;
        if (mag < threshold || (needsRearm && !this.tapArmed)) return;
        if (needsRearm) this.tapArmed = false;
        const pairing = this.pendingTap && now <= this.pendingTap.deadline;
        const spacing = pairing ? MIN_DOUBLE_TAP_GAP : Math.max(80, Number(tap.cooldownMs) || 140);
        if (now - this.lastHitTime < spacing) return;
        if (tap.waveFilter) {
            this.candidateTap = { hitTime: now, peakMag: mag };
        } else {
            this._routeTapHit(now, mag, tap, dbl, maxSpike);
        }
    }

    _routeTapHit(hitTime, peakMag, tap, dbl, maxSpike) {
        this.lastHitTime = hitTime;
        if (!dbl.enabled) {
            this.triggerGesture('tap', tap, 'Tap', `${peakMag.toFixed(1)}m/s²`);
            return;
        }

        const winMs = Math.max(150, Math.min(1200, Number(dbl.windowMs) || 450));
        const first = this.pendingTap;
        if (first && hitTime <= first.deadline) {
            clearTimeout(first.timer);
            this.pendingTap = null;
            const gap = Math.round(hitTime - first.hitTime);
            this.triggerGesture('doubleTap', dbl, 'DoubleTap', `gap=${gap}/${winMs}ms`);
            return;
        }
        if (first) this._finishSingleTap(tap);

        const pending = { hitTime, peakMag, deadline: hitTime + winMs, timer: null };
        this.pendingTap = pending;
        pending.timer = setTimeout(() => {
            const candidate = this.candidateTap;
            // A second impact that started in time can finish after the pairing window.
            if (candidate && candidate.hitTime <= pending.deadline) {
                const remaining = candidate.hitTime + maxSpike - performance.now();
                if (remaining > 0) {
                    pending.timer = setTimeout(() => this._finishSingleTap(tap), remaining);
                    return;
                }
            }
            this._finishSingleTap(tap);
        }, Math.max(0, pending.deadline - performance.now()));
    }

    _finishSingleTap(tap) {
        const pending = this.pendingTap;
        clearTimeout(pending.timer);
        this.pendingTap = null;
        if (tap.enabled) this.triggerGesture('tap', tap, 'Tap', `${pending.peakMag.toFixed(1)}m/s²`);
    }

    _clearTapState() {
        if (this.pendingTap) clearTimeout(this.pendingTap.timer);
        this.pendingTap = null;
        this.candidateTap = null;
        this.tapArmed = true;
        this.lastHitTime = -Infinity;
    }

    _handleOrientation(e) {
        if (this.calibrating) return;
        const now = performance.now();

        const fl = this.config.flip;
        if (fl && fl.enabled) {
            const beta = e.beta;
            const gamma = e.gamma;
            const flipped = (beta !== null && Math.abs(beta) > 110) || (gamma !== null && Math.abs(gamma) > 110);
            if (flipped !== this.isUpsideDown) {
                const cd = Number(fl.cooldownMs) || 600;
                if ((now - this.lastFlipTime) > cd) {
                    this.isUpsideDown = flipped;
                    this.lastFlipTime = now;
                    this.triggerGesture('flip', fl, 'Flip', flipped ? 'down' : 'up');
                }
            }
        }

        const tb = this.config.tiltBeta;
        if (tb && tb.enabled && e.beta !== null) {
            const val = this._mapAngle(e.beta, Number(tb.minDeg), Number(tb.maxDeg), Number(tb.minVal), Number(tb.maxVal));
            const step = Math.max(1, Number(tb.step) || 2);
            if (Math.abs(val - this.lastBetaVal) >= step) {
                this.lastBetaVal = val;
                this.sendCC(tb.cc, val, `Beta ${Math.round(e.beta)}°`);
            }
        }

        const tg = this.config.tiltGamma;
        if (tg && tg.enabled && e.gamma !== null) {
            const val = this._mapAngle(e.gamma, Number(tg.minDeg), Number(tg.maxDeg), Number(tg.minVal), Number(tg.maxVal));
            const step = Math.max(1, Number(tg.step) || 2);
            if (Math.abs(val - this.lastGammaVal) >= step) {
                this.lastGammaVal = val;
                this.sendCC(tg.cc, val, `Gamma ${Math.round(e.gamma)}°`);
            }
        }
    }

    _mapAngle(angle, minDeg, maxDeg, minVal, maxVal) {
        if (maxDeg === minDeg) return minVal;
        const lo = Math.min(minDeg, maxDeg);
        const hi = Math.max(minDeg, maxDeg);
        const clamped = Math.max(lo, Math.min(hi, angle));
        const norm = (clamped - minDeg) / (maxDeg - minDeg);
        return Math.round(minVal + norm * (maxVal - minVal));
    }

    async startCalibration(durationMs = 5000, onComplete) {
        const ok = await this.startSensors();
        if (!ok) {
            if (onComplete) onComplete({ ok: false, message: 'Could not start motion sensors. Open the app over HTTPS and check your browser permissions.' });
            return false;
        }
        if (this.calTimer) clearTimeout(this.calTimer);
        this.calSamples = [];
        this._clearTapState();
        this.calibrating = true;
        this.log(`Calibration started (${Math.round(durationMs / 1000)}s) — MIDI paused.`);
        this.emit('calibration', this.getSnapshot());

        this.calTimer = setTimeout(() => {
            const result = this.finishCalibration();
            if (onComplete) onComplete(result);
        }, durationMs);
        return true;
    }

    finishCalibration() {
        this.calibrating = false;
        if (this.calTimer) {
            clearTimeout(this.calTimer);
            this.calTimer = null;
        }

        if (this.calSamples.length < 5) {
            this.emit('calibration', this.getSnapshot());
            return { ok: false, message: 'Not enough motion samples captured.' };
        }

        const mags = this.calSamples.map((s) => s.mag).sort((a, b) => a - b);
        const noiseFloor = mags[Math.floor(mags.length * 0.65)] || 0.5;
        const maxPeak = mags[mags.length - 1];
        const minSpike = Math.max(noiseFloor * 2.2, noiseFloor + 1.8);

        const peaks = [];
        for (let i = 1; i < this.calSamples.length - 1; i++) {
            const prev = this.calSamples[i - 1].mag;
            const curr = this.calSamples[i].mag;
            const next = this.calSamples[i + 1].mag;
            if (curr >= prev && curr >= next && curr >= minSpike) {
                const t = this.calSamples[i].t;
                if (!peaks.length || (t - peaks[peaks.length - 1].t) > 160) {
                    peaks.push({ t, mag: curr });
                } else if (curr > peaks[peaks.length - 1].mag) {
                    peaks[peaks.length - 1] = { t, mag: curr };
                }
            }
        }

        if (!peaks.length) {
            this.emit('calibration', this.getSnapshot());
            return { ok: false, message: `No taps above noise floor (max ${maxPeak.toFixed(1)} m/s²).` };
        }

        const weakest = Math.min(...peaks.map((p) => p.mag));
        const suggestedThreshold = Math.max(2, Math.min(35, Math.round((noiseFloor + (weakest - noiseFloor) * 0.45) * 2) / 2));

        const gaps = [];
        for (let i = 1; i < peaks.length; i++) {
            const dt = peaks[i].t - peaks[i - 1].t;
            if (dt >= 120 && dt <= 1100) gaps.push(dt);
        }

        const suggestedWindow = gaps.length
            ? Math.max(200, Math.min(1200, Math.round((Math.max(...gaps) + 130) / 10) * 10))
            : null;

        this.log(`Calibration done: thresh=${suggestedThreshold} m/s²${suggestedWindow ? `, window=${suggestedWindow} ms` : ''}`);
        this.emit('calibration', this.getSnapshot());

        return {
            ok: true,
            peakCount: peaks.length,
            noiseFloor,
            weakest,
            maxPeak,
            suggestedThreshold,
            suggestedWindow
        };
    }

    async enterBlackout() {
        this.blackoutActive = true;
        this.blackoutStart = performance.now();
        this.blackoutSamples = 0;
        this.blackoutMidiCount = 0;
        this.blackoutStalls = 0;
        await this._requestWakeLock('blackout');
        this.emit('blackout', this.getSnapshot());
    }

    exitBlackout() {
        if (!this.blackoutActive) return;
        const durSec = ((performance.now() - this.blackoutStart) / 1000).toFixed(1);
        const snap = this.getSnapshot();
        const liveNow = this.sensorsRunning && snap.sinceLastMs !== null && snap.sinceLastMs <= 1500;

        this.blackoutActive = false;
        if (this.wakeLock) {
            this.wakeLock.release().catch(() => { });
            this.wakeLock = null;
        }
        if (this.sensorsRunning) this._attachListeners();

        this.log(
            `Exited blackout (${durSec}s): ${liveNow ? 'LIVE' : 'IDLE/STALLED'} | ` +
            `Samples: ${this.blackoutSamples} | MIDI: ${this.blackoutMidiCount} | Stalls: ${this.blackoutStalls}`
        );
        this.emit('blackout', this.getSnapshot());
    }

    async _requestWakeLock(reason = '') {
        if (!('wakeLock' in navigator)) return;
        try {
            this.wakeLock = await navigator.wakeLock.request('screen');
            this.log(`Wake lock acquired (${reason}).`);
        } catch (err) {
            this.log(`Wake lock note (${reason}): ${err.message}`);
        }
    }

    async _handleVisibility() {
        if (document.visibilityState === 'visible') {
            if (this.sensorsRunning) this._attachListeners();
            if (this.blackoutActive) await this._requestWakeLock('visible');
        }
    }
}

export const engine = new MotionMidiEngine();
