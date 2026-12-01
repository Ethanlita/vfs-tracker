/* Local prototype pitch measurement, native mono PCM. All times are seconds on the audio clock.
 * analyzePitch(pcm, rate, {missing:[{start,end}]}) returns frames with nullable hz and a quality proxy.
 * measureToken(analysis, {id,start,end,confirmed:true}) uses only windows enclosed in a manually confirmed vowel.
 * Assign the same id only to the same highlighted item in the same material and context.
 * compareTokens(a,b,{repeatabilitySemitones}) compares B to A. Supply a positive measured repeatability
 * limit to classify direction. Without it the empirical difference is available, direction is uncalibrated.
 * coverage = accepted complete windows / all complete windows in the selected interval; overlapping
 * windows and their period scores are correlated. p25 and p75 describe variation, not confidence limits.
 * Estimates beyond 60–650 Hz are out of scope. QA cutoffs are provisional, not clinical cutoffs.
 * Periodicity/level describe recording evidence, not calibrated probabilities or attribution to a speaker.
 * Clear tones from another source can pass. No model is used to infer speech boundaries or anatomy.
 */
(function (root) {
  'use strict';
  const semitones = (toHz, fromHz) => 12 * Math.log2(toHz / fromHz);

  function quantile(values, fraction) {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const i = (sorted.length - 1) * fraction;
    return sorted[Math.floor(i)] + (sorted[Math.ceil(i)] - sorted[Math.floor(i)]) * (i % 1);
  }

  function dropRate(x, sampleRate) {
    const step = Math.max(1, Math.floor(sampleRate / 5000));
    if (step === 1) return {
      x,
      rate: sampleRate
    };
    // Band-limit before decimation. Compute clipping and signal level on the original input.
    const radius = 4 * step,
      cutoff = 0.38 / step,
      weights = [];
    for (let k = -radius; k <= radius; k++) {
      const v = k ? Math.sin(2 * Math.PI * cutoff * k) / (Math.PI * k) : 2 * cutoff;
      weights.push(v * (0.5 + 0.5 * Math.cos(Math.PI * k / radius)));
    }
    const sum = weights.reduce((a, b) => a + b, 0);
    const y = new Float32Array(Math.ceil(x.length / step));
    for (let j = 0; j < y.length; j++) {
      let v = 0;
      for (let k = -radius; k <= radius; k++) {
        const n = j * step + k;
        if (n >= 0 && n < x.length && Number.isFinite(x[n])) v += weights[k + radius] * x[n];
      }
      y[j] = v / sum;
    }
    return {
      x: y,
      rate: sampleRate / step
    };
  }

  function pitchFrame(x, base, size, rate) {
    const maxLag = Math.ceil(rate / 60);
    const count = size - maxLag - 1;
    // YIN cumulative mean-normalized difference, using identical overlap at every lag.
    const d = new Float64Array(maxLag + 2);
    let running = 0;
    for (let lag = 1; lag <= maxLag + 1; lag++) {
      let delta = 0;
      for (let i = 0; i < count; i++) {
        const v = x[base + i] - x[base + i + lag];
        delta += v * v;
      }
      running += delta;
      d[lag] = running > 0 ? lag * delta / running : 1;
    }
    // Check short lags too. Skipping them would map a 900 Hz tone to its 450 Hz subharmonic.
    let lag = 2;
    for (; lag <= maxLag; lag++) {
      if (d[lag] <= 0.16 && d[lag] <= d[lag - 1] && d[lag] < d[lag + 1]) break;
    }
    if (lag > maxLag) return null;
    const denom = d[lag - 1] - 2 * d[lag] + d[lag + 1];
    const adjustment = denom > 0 ? (d[lag - 1] - d[lag + 1]) / (2 * denom) : 0;
    const hz = rate / (lag + Math.max(-0.5, Math.min(0.5, adjustment)));
    if (hz < 60 || hz > 650) return null;
    // Independently check whether the selected period repeats across the entire frame.
    let energyA = 0,
      energyB = 0,
      cross = 0,
      sumA = 0,
      sumB = 0;
    const width = size - lag;
    for (let i = 0; i < width; i++) {
      const a = x[base + i],
        b = x[base + i + lag];
      energyA += a * a;
      energyB += b * b;
      cross += a * b;
      sumA += a;
      sumB += b;
    }
    const variance = Math.sqrt(Math.max(0, energyA - sumA * sumA / width) * Math.max(0, energyB - sumB *
      sumB / width));
    const agreement = variance > 0 ? (cross - sumA * sumB / width) / variance : 0;
    if (agreement < 0.82) return null;
    return {
      hz,
      periodicity: Math.max(0, Math.min(1 - d[lag], agreement, 1))
    };
  }

  function analyzePitch(pcm, sampleRate, {
    missing = []
  } = {}) {
    if (!(pcm instanceof Float32Array) || !Number.isFinite(sampleRate) || sampleRate < 8000 ||
      sampleRate > 192000)
      throw new TypeError('Expected mono Float32 PCM and a sample rate from 8000 to 192000 Hz');
    if (!Array.isArray(missing) || missing.some(s => !Number.isFinite(s.start) || !Number.isFinite(s
        .end) || s.end <= s.start)) throw new TypeError('Invalid missing interval');
    const duration = pcm.length / sampleRate;
    const {
      x,
      rate
    } = dropRate(pcm, sampleRate);
    const size = Math.round(0.05 * rate),
      hop = 0.01,
      frames = [];
    for (let n = 0;; n++) {
      const start = n * hop,
        base = Math.round(start * rate);
      const first = Math.round(start * sampleRate),
        end = start + 0.05;
      const last = Math.round(end * sampleRate);
      if (last > pcm.length || base + size > x.length) break;
      let energy = 0,
        dc = 0,
        clipped = 0,
        invalid = false;
      for (let i = first; i < last; i++) {
        const v = pcm[i];
        if (!Number.isFinite(v)) {
          invalid = true;
          break;
        }
        dc += v;
        energy += v * v;
        if (Math.abs(v) >= 0.995) clipped++;
      }
      const len = last - first,
        rms = Math.sqrt(Math.max(0, energy / len - (dc / len) ** 2));
      const db = Math.max(-120, 20 * Math.log10(rms || 1e-6));
      const f = {
        start,
        end,
        t: start + 0.025,
        hz: null,
        periodicity: null,
        db,
        reason: null
      };
      if (invalid || missing.some(r => r.start < end && r.end > start)) f.reason = 'missing';
      else if (clipped / len >= 0.003) f.reason = 'clipped';
      else if (db < -57) f.reason = 'quiet';
      else {
        const candidate = pitchFrame(x, base, size, rate);
        if (candidate) Object.assign(f, candidate);
        else f.reason = 'aperiodic';
      }
      frames.push(f);
    }
    return {
      version: 'local-yin-1',
      duration,
      sampleRate,
      window: 0.05,
      hop,
      frames
    };
  }

  function measureToken(analysis, token) {
    const {
      id,
      start,
      end,
      confirmed
    } = token || {};
    const fail = (reason, evidence = {}) => ({
      ok: false,
      id,
      reason,
      ...evidence
    });
    if (confirmed !== true || typeof id !== 'string' || !id.trim()) return fail('unconfirmed');
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end > analysis.duration + 1e-7 ||
      end <= start) return fail('bounds');
    const fs = analysis.frames.filter(f => f.start >= start - 1e-8 && f.end <= end + 1e-8);
    if (fs.length < 5) return fail('too_short');
    const good = fs.filter(f => f.hz !== null),
      coverage = good.length / fs.length;
    const info = {
      coverage,
      frames: fs.length,
      voicedFrames: good.length
    };
    if (fs.some(f => f.reason === 'missing')) return fail('missing', info);
    if (fs.filter(f => f.reason === 'clipped').length / fs.length >= 0.12) return fail('clipped', info);
    if (good.length < 5 || coverage < 0.60) return fail('insufficient_voicing', info);
    let largeJump = false,
      longestGap = 0;
    for (let i = 1; i < good.length; i++) {
      const a = good[i - 1],
        b = good[i];
      const gap = b.t - a.t;
      longestGap = Math.max(longestGap, gap);
      if (gap <= 0.12 && Math.abs(semitones(b.hz, a.hz)) > (gap <= 0.035 ? 7 : 10)) largeJump = true;
    }
    if (largeJump) return fail('unstable_or_octave_jump', info);
    const center = (start + end) / 2;
    const thirds = [
        [],
        [],
        []
      ],
      values = [],
      consistency = [];
    for (const f of good) {
      values.push(f.hz);
      consistency.push(f.periodicity);
      thirds[Math.min(2, Math.floor(3 * (f.t - start) / (end - start)))].push(f.hz);
    }
    // An incomplete beginning or end can hide a tone excursion even when median F0 survives.
    const supported = thirds.every(v => v.length >= 2);
    const pitch = quantile(values, 0.5),
      p25 = quantile(values, 0.25),
      p75 = quantile(values, 0.75);
    const level = supported && longestGap <= 0.065 && !fs.some(f => f.reason === 'clipped') && coverage >=
      0.80 && good.length >= 8 && quantile(consistency, 0.25) >= 0.90 ? 'strong' : 'limited';
    const contourHz = thirds.map(v => v.length >= 2 ? quantile(v, 0.5) : null);
    return {
      ok: true,
      id,
      start,
      end,
      center,
      ...info,
      level,
      pitchHz: pitch,
      p25,
      p75,
      contourHz,
      contourSemitones: supported ? semitones(contourHz[2], contourHz[0]) : null,
      periodicityMedian: quantile(consistency, 0.5)
    };
  }

  function compareTokens(a, b, {
    repeatabilitySemitones = null
  } = {}) {
    if (!a?.ok || !b?.ok) return {
      ok: false,
      reason: 'unmeasurable',
      reasonA: a?.reason,
      reasonB: b?.reason
    };
    if (![a.pitchHz, b.pitchHz].every(hz => Number.isFinite(hz) && hz > 0)) return {
      ok: false,
      reason: 'unmeasurable'
    };
    if (a.id !== b.id) return {
      ok: false,
      reason: 'different_token'
    };
    if (a.level !== 'strong' || b.level !== 'strong') return {
      ok: false,
      reason: 'limited_quality'
    };
    const delta = semitones(b.pitchHz, a.pitchHz);
    const threshold = Number.isFinite(repeatabilitySemitones) && repeatabilitySemitones > 0 ?
      repeatabilitySemitones : null;
    const direction = threshold === null ? 'uncalibrated' : Math.abs(delta) <= threshold ?
      'within_repeatability' : delta > 0 ? 'higher' : 'lower';
    return {
      ok: true,
      deltaSemitones: delta,
      direction,
      threshold,
      deltaContourSemitones: a.contourSemitones === null || b.contourSemitones === null ? null : b
        .contourSemitones - a.contourSemitones
    };
  }
  root.VFSPitch = Object.freeze({
    analyzePitch,
    measureToken,
    compareTokens
  });
})(window);
