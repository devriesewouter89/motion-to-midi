const PRESETS_KEY = 'motion_midi_mp_presets_v1';
const ACTIVE_KEY = 'motion_midi_mp_active_v1';

export const DEFAULT_PRESETS = {
    'QC Switch E + F (CC 39/40)': {
        midiChannel: 1,
        tap: { enabled: true, cc: 39, mode: 'pulse', threshold: 12, cooldownMs: 250, waveFilter: true, maxSpikeMs: 120 },
        doubleTap: { enabled: true, cc: 40, mode: 'pulse', windowMs: 450 },
        shake: { enabled: false, cc: 20, mode: 'toggle', threshold: 22, minBurstMs: 220, cooldownMs: 600 },
        flip: { enabled: false, cc: 45, mode: 'toggle', cooldownMs: 800 },
        tiltBeta: { enabled: false, cc: 1, minDeg: 0, maxDeg: 90, minVal: 0, maxVal: 127, step: 2 },
        tiltGamma: { enabled: false, cc: 2, minDeg: -45, maxDeg: 45, minVal: 0, maxVal: 127, step: 2 }
    },
    'QC Expression + Tap Tempo': {
        midiChannel: 1,
        tap: { enabled: true, cc: 44, mode: 'pulse', threshold: 11, cooldownMs: 220, waveFilter: true, maxSpikeMs: 120 },
        doubleTap: { enabled: false, cc: 46, mode: 'toggle', windowMs: 450 },
        shake: { enabled: false, cc: 21, mode: 'pulse', threshold: 22, minBurstMs: 220, cooldownMs: 600 },
        flip: { enabled: true, cc: 45, mode: 'toggle', cooldownMs: 900 },
        tiltBeta: { enabled: true, cc: 1, minDeg: 0, maxDeg: 90, minVal: 0, maxVal: 127, step: 2 },
        tiltGamma: { enabled: false, cc: 2, minDeg: -45, maxDeg: 45, minVal: 0, maxVal: 127, step: 2 }
    }
};

function clone(obj) {
    return JSON.parse(JSON.stringify(obj));
}

export function getPresets() {
    try {
        const raw = localStorage.getItem(PRESETS_KEY);
        if (!raw) {
            const initial = clone(DEFAULT_PRESETS);
            localStorage.setItem(PRESETS_KEY, JSON.stringify(initial));
            return initial;
        }
        return JSON.parse(raw);
    } catch {
        return clone(DEFAULT_PRESETS);
    }
}

export function savePresetsMap(map) {
    localStorage.setItem(PRESETS_KEY, JSON.stringify(map));
}

export function getActivePresetName() {
    const presets = getPresets();
    const names = Object.keys(presets);
    const saved = localStorage.getItem(ACTIVE_KEY);
    if (saved && presets[saved]) return saved;
    return names[0] || '';
}

export function getActiveConfig() {
    const presets = getPresets();
    const name = getActivePresetName();
    const base = clone(DEFAULT_PRESETS['QC Switch E + F (CC 39/40)']);
    const current = presets[name] ? presets[name] : base;
    return {
        name,
        config: {
            ...base,
            ...current,
            tap: { ...base.tap, ...(current.tap || {}) },
            doubleTap: { ...base.doubleTap, ...(current.doubleTap || {}) },
            shake: { ...base.shake, ...(current.shake || {}) },
            flip: { ...base.flip, ...(current.flip || {}) },
            tiltBeta: { ...base.tiltBeta, ...(current.tiltBeta || {}) },
            tiltGamma: { ...base.tiltGamma, ...(current.tiltGamma || {}) }
        }
    };
}

export function saveActiveConfig(name, config, addToPresets = true) {
    const cleanName = (name || getActivePresetName() || 'Custom Rig').trim();
    localStorage.setItem(ACTIVE_KEY, cleanName);
    if (addToPresets) {
        const presets = getPresets();
        presets[cleanName] = clone(config);
        savePresetsMap(presets);
    }
    return cleanName;
}

export function deletePreset(name) {
    const presets = getPresets();
    delete presets[name];
    savePresetsMap(presets);
    const remaining = Object.keys(presets);
    const nextName = remaining[0] || '';
    if (nextName) localStorage.setItem(ACTIVE_KEY, nextName);
    else localStorage.removeItem(ACTIVE_KEY);
    return nextName;
}

export function exportPresetsJSON() {
    return JSON.stringify({
        active: getActivePresetName(),
        presets: getPresets()
    }, null, 2);
}

export function importPresetsJSON(jsonText) {
    const parsed = JSON.parse(jsonText);
    const incoming = parsed.presets && typeof parsed.presets === 'object' ? parsed.presets : parsed;
    if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) {
        throw new Error('Invalid preset JSON structure.');
    }
    const merged = { ...getPresets(), ...incoming };
    savePresetsMap(merged);
    const firstImported = Object.keys(incoming)[0];
    if (firstImported) localStorage.setItem(ACTIVE_KEY, firstImported);
    return Object.keys(incoming).length;
}