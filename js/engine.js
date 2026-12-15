import { getActiveConfig } from './storage.js';

class MotionMidiEngine {
    constructor() {
        const { name, config } = getActiveConfig();
        this.presetName = name;
        this.config = config;

        this.midiAccess = null;
        this.outputs = [];
        this.selectedPortId = localStorage.getItem('motion_midi_port_id') || '';
        this.selectedOutput = null;

        this.sensorsRunning = false;
        this.lastMotionTime = 0;
        this.sensorStalled = false;
        this.watchdogId = null;

        this.prevMag = 0;
        this.highBandStart = 0;
        this.candidateTap = null;
        this.lastHitTime = 0;
        this.lastTapHitTime = 0;
        this.pendingSingleTimer = null;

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
        if (this.logs.length > 80) this.logs.length = 80;
        this.emit('log', { message: msg });
    }

    reloadConfig() {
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
            sensorStalled: this.sensorStalled,
            sinceLastMs,
            blackoutActive: this.blackoutActive,
            calibrating: this.calibrating,
            logs: this.logs
        };
    }

    async initMIDI() {
        if (!navigator.requestMIDIAccess) {
            this.log('Web MIDI API is not available in this browser.');
            return;
        }
        try {
            this.midiAccess = await navigator.requestMIDIAccess({ sysex: false });
            this.midiAccess.onstatechange = () => this.refreshPorts();
            this.refreshPorts();
        } catch (err) {
            this.log(`MIDI error: ${err.message}`);
        }
    }

    refreshPorts() {
        if (!this.midiAccess) return;
        this.outputs = Array.from(this.midiAccess.outputs.values());
        let chosen = this.outputs.find((o) => o.id === this.selectedPortId);
        if (!chosen) {
            chosen = this.outputs.find((o) => o.name.toLowerCase().includes('widi')) || this.outputs[0] || null;
        }
        this.selectedOutput = chosen;
        this.selectedPortId = chosen ? chosen.id : '';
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

    sendCC(cc, value) {
        const ch = Math.max(1, Math.min(16, parseInt(this.config.midiChannel, 10) || 1)) - 1;
        const ccNum = Math.max(0, Math.min(127, parseInt(cc, 10) || 0));
        const val = Math.max(0, Math.min(127, Math.round(value)));
        if (this.selectedOutput) {
            this.selectedOutput.send([0xB0 | ch, ccNum, val]);
        }
        if (this.blackoutActive) this.blackoutMidiCount++;
        this.log(`Ch ${ch + 1} | CC #${ccNum} | Val ${val}${this.selectedOutput ? '' : ' (no port)'}`);
    }

    triggerGesture(gestureKey, spec) {
        const cc = spec.cc;
        const mode = spec.mode || 'pulse';
        if (mode === 'pulse') {
            this.sendCC(cc, 127);
        } else if (mode === 'toggle') {
            const stateKey = `${gestureKey}_${cc}`;
            this.toggleStates[stateKey] = !this.toggleStates[stateKey];
            this.sendCC(cc, this.toggleStates[stateKey] ? 127 : 0);
        } else if (mode === 'momentary') {
            this.sendCC(cc, 127);
            setTimeout(() => this.sendCC(cc, 0), 80);
        }
    }

    async startSensors() {
        await this.initMIDI();
        if (typeof DeviceMotionEvent !== 'undefined' && typeof DeviceMotionEvent.requestPermission === 'function') {
            try {
                const perm = await DeviceMotionEvent.requestPermission();
                if (perm !== 'granted') {
                    this.log('Motion sensor permission denied.');
                    return false;
                }
            } catch (err) {
                this.log(`Sensor permission error: ${err.message}`);
                return false;
            }
        }
        if (!this.sensorsRunning) {
            this.lastMotionTime = performance.now();
            this._attachListeners();
            this._startWatchdog();
            this.sensorsRunning = true;
            this.log('Sensors active.');
            this.emit('sensors', this.getSnapshot());
        }
        return true;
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
                    this.log(`WARN: Sensor stalled (${Math.round(age)} ms) — re-attaching.`);
                }
                this._attachListeners();
            }
            this.emit('watchdog', this.getSnapshot());
        }, 1500);
    }

    _handleMotion(e) {
        const acc = e.acceleration;
        if (!acc || acc.x === null) return;
        const now = performance.now();
        this.lastMotionTime = now;
        if (this.sensorStalled) {
            this.sensorStalled = false;
            this.log('Sensor stream recovered.');
        }
        if (this.blackoutActive) this.blackoutSamples++;

        const mag = Math.sqrt(acc.x * acc.x + acc.y * acc.y + acc.z * acc.z);
        this.emit('meter', { tapMag: mag });

        if (this.calibrating) {
            this.calSamples.push({ t: now, mag });
            this.prevMag = mag;
            return;
        }

        // 1. Shake detection (rolling peak window over ~550ms)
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
                this.triggerGesture('shake', sh);
            }
        }

        // 2. Single & Double Tap detection
        const tap = this.config.tap;
        const dbl = this.config.doubleTap;
        if (tap && tap.enabled) {
            const thresh = Number(tap.threshold) || 12;
            const cooldown = Math.max(60, Number(tap.cooldownMs) || 140);
            const lowBand = thresh * 0.55;

            if (mag >= lowBand) {
                if (!this.highBandStart) this.highBandStart = now;
            } else {
                this.highBandStart = 0;
            }

            if (!tap.waveFilter) {
                if (mag >= thresh && (now - this.lastHitTime) > cooldown) {
                    this.lastHitTime = now;
                    this._routeTapHit(now, tap, dbl);
                }
            } else {
                const maxSpike = Number(tap.maxSpikeMs) || 140;
                const jump = mag - this.prevMag;
                if (mag >= thresh && jump >= thresh * 0.2 && !this.candidateTap && (now - this.lastHitTime) > cooldown) {
                    this.candidateTap = { startT: this.highBandStart || now, hitT: now };
                }
                if (this.candidateTap) {
                    const width = now - this.candidateTap.startT;
                    if (width > maxSpike) {
                        this.candidateTap = null;
                    } else if (mag < lowBand || (now - this.candidateTap.hitT) >= 45) {
                        if (width <= maxSpike && (now - this.lastHitTime) > cooldown) {
                            this.lastHitTime = this.candidateTap.hitT;
                            this._routeTapHit(this.candidateTap.hitT, tap, dbl);
                        }
                        this.candidateTap = null;
                    }
                }
            }
        }

        this.prevMag = mag;
    }

    _routeTapHit(hitTime, tap, dbl) {
        const dblActive = dbl && dbl.enabled;
        const winMs = Math.max(180, Math.min(1200, Number(dbl && dbl.windowMs) || 450));

        if (!dblActive) {
            this.triggerGesture('tap', tap);
            return;
        }

        if (this.pendingSingleTimer && this.lastTapHitTime > 0 && (hitTime - this.lastTapHitTime) <= winMs) {
            clearTimeout(this.pendingSingleTimer);
            this.pendingSingleTimer = null;
            this.lastTapHitTime = 0;
            this.triggerGesture('doubleTap', dbl);
        } else {
            if (this.pendingSingleTimer) clearTimeout(this.pendingSingleTimer);
            this.lastTapHitTime = hitTime;
            this.pendingSingleTimer = setTimeout(() => {
                this.pendingSingleTimer = null;
                this.lastTapHitTime = 0;
                this.triggerGesture('tap', tap);
            }, winMs);
        }
    }

    _handleOrientation(e) {
        if (this.calibrating) return;
        const now = performance.now();

        // 3. Flip detection (triggers on state transition past ~110 deg beta or gamma)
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
                    this.triggerGesture('flip', fl);
                }
            }
        }

        // 4. Front/Back Tilt (beta)
        const tb = this.config.tiltBeta;
        if (tb && tb.enabled && e.beta !== null) {
            const val = this._mapAngle(e.beta, Number(tb.minDeg), Number(tb.maxDeg), Number(tb.minVal), Number(tb.maxVal));
            const step = Math.max(1, Number(tb.step) || 2);
            if (Math.abs(val - this.lastBetaVal) >= step) {
                this.lastBetaVal = val;
                this.sendCC(tb.cc, val);
            }
        }

        // 5. Left/Right Tilt (gamma)
        const tg = this.config.tiltGamma;
        if (tg && tg.enabled && e.gamma !== null) {
            const val = this._mapAngle(e.gamma, Number(tg.minDeg), Number(tg.maxDeg), Number(tg.minVal), Number(tg.maxVal));
            const step = Math.max(1, Number(tg.step) || 2);
            if (Math.abs(val - this.lastGammaVal) >= step) {
                this.lastGammaVal = val;
                this.sendCC(tg.cc, val);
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
        if (!ok) return false;
        if (this.calTimer) clearTimeout(this.calTimer);
        this.calSamples = [];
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