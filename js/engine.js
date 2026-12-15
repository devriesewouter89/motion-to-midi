// 2. Single & Double Tap detection (individual impulse width per tap)
const tap = this.config.tap;
const dbl = this.config.doubleTap;
if (tap && tap.enabled) {
    const thresh = Number(tap.threshold) || 12;
    const dblActive = Boolean(dbl && dbl.enabled);
    const winMs = Math.max(200, Math.min(1200, Number(dbl && dbl.windowMs) || 450));
    const minSpacing = dblActive && this.pendingSingleTimer ? 110 : Math.max(80, Number(tap.cooldownMs) || 140);
    const lowBand = thresh * 0.55;

    if (!tap.waveFilter) {
        if (mag >= thresh && (now - this.lastHitTime) > minSpacing) {
            this.lastHitTime = now;
            this._routeTapHit(now, mag, tap, dbl);
        }
    } else {
        const maxSpike = Number(tap.maxSpikeMs) || 180;
        if (mag >= thresh && !this.candidateTap && (now - this.lastHitTime) > minSpacing) {
            this.candidateTap = { startT: now, hitT: now, peakMag: mag };
        }
        if (this.candidateTap) {
            if (mag > this.candidateTap.peakMag) this.candidateTap.peakMag = mag;
            const width = now - this.candidateTap.startT;
            if (width > maxSpike) {
                this.candidateTap = null;
            } else if (mag < lowBand || (now - this.candidateTap.hitT) >= 20) {
                if (width <= maxSpike && (now - this.lastHitTime) > minSpacing) {
                    const hitTime = this.candidateTap.hitT;
                    const peak = this.candidateTap.peakMag;
                    this.candidateTap = null;
                    this.lastHitTime = hitTime;
                    this._routeTapHit(hitTime, peak, tap, dbl);
                } else {
                    this.candidateTap = null;
                }
            }
        }
    }
}

this.prevMag = mag;
  }

_routeTapHit(hitTime, peakMag, tap, dbl) {
    const dblActive = Boolean(dbl && dbl.enabled);
    const winMs = Math.max(200, Math.min(1200, Number(dbl && dbl.windowMs) || 450));

    if (!dblActive) {
        this.triggerGesture('tap', tap, 'Tap', `${peakMag.toFixed(1)}m/s²`);
        return;
    }

    if (this.pendingSingleTimer && this.lastTapHitTime > 0) {
        const gap = Math.round(hitTime - this.lastTapHitTime);
        if (gap >= 110 && gap <= winMs) {
            clearTimeout(this.pendingSingleTimer);
            this.pendingSingleTimer = null;
            this.lastTapHitTime = 0;
            this.lastHitTime = hitTime + (Number(tap.cooldownMs) || 160);
            this.triggerGesture('doubleTap', dbl, 'DoubleTap', `gap=${gap}/${winMs}ms`);
            return;
        }
        this.log(`DblCheck: second hit at ${gap}ms (window ${winMs}ms)`);
        return;
    }

    this.lastTapHitTime = hitTime;
    const savedPeak = peakMag;
    this.pendingSingleTimer = setTimeout(() => {
        this.pendingSingleTimer = null;
        this.lastTapHitTime = 0;
        this.triggerGesture('tap', tap, 'Tap', `${savedPeak.toFixed(1)}m/s²`);
    }, winMs);
}