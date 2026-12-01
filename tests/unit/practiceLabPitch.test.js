// @vitest-environment node
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const file = resolve(dirname(fileURLToPath(import.meta.url)), '../../public/practice-lab/pitch.js');
const context = { window: {}, Float32Array };
runInNewContext(readFileSync(file, 'utf8'), context);
const { analyzePitch, measureToken, compareTokens } = context.window.VFSPitch;
const rate = 16000;
const token = { id: 'line1/di4/0', start: 0, end: 0.4, confirmed: true };

function vowel(hz) {
  return Float32Array.from({ length: Math.round(rate * token.end) }, (_, i) => {
    const phase = 2 * Math.PI * hz * i / rate;
    return 0.18 * Math.sin(phase) + 0.28 * Math.sin(2 * phase) + 0.11 * Math.sin(3 * phase);
  });
}

describe('practice lab vowel pitch', () => {
  it('recovers the fundamental with a louder second harmonic and preserves a repeated reading', () => {
    const sample = measureToken(analyzePitch(vowel(175), rate), token);
    expect(sample.level).toBe('strong');
    expect(Math.abs(sample.pitchHz - 175)).toBeLessThan(1);
    expect(sample.coverage).toBeGreaterThan(0.95);
    expect(compareTokens(sample, sample, { repeatabilitySemitones: 0.5 })).toMatchObject({
      ok: true, deltaSemitones: 0, direction: 'within_repeatability',
    });
  });

  it('reports B minus A without asserting direction until a repeatability limit is supplied', () => {
    const a = measureToken(analyzePitch(vowel(180), rate), token);
    const b = measureToken(analyzePitch(vowel(180 * 2 ** (2 / 12)), rate), token);
    const difference = compareTokens(a, b);
    expect(difference.deltaSemitones).toBeCloseTo(2, 1);
    expect(difference.direction).toBe('uncalibrated');
    expect(compareTokens(a, b, { repeatabilitySemitones: 0.5 }).direction).toBe('higher');
    expect(compareTokens(b, a, { repeatabilitySemitones: 0.5 }).direction).toBe('lower');
    expect(compareTokens(a, b, { repeatabilitySemitones: 3 }).direction).toBe('within_repeatability');
    expect(compareTokens(a, { ...b, id: 'another/di4/0' }).ok).toBe(false);
  });

  it('requires confirmed boundaries and rejects a device gap even when the measured windows are periodic', () => {
    const pcm = vowel(180);
    const recorded = analyzePitch(pcm, rate, { missing: [{ start: 0.20, end: 0.21 }] });
    expect(measureToken(recorded, { ...token, confirmed: false })).toMatchObject({ ok: false, reason: 'unconfirmed' });
    expect(measureToken(recorded, token)).toMatchObject({ ok: false, reason: 'missing' });
    expect(measureToken(recorded, { ...token, end: 0.18 }).ok).toBe(true);
  });

  it('abstains when only a short part of the marked vowel contributes pitch', () => {
    const pcm = vowel(190);
    pcm.fill(0, Math.round(rate * 0.09));
    const measurement = measureToken(analyzePitch(pcm, rate), token);
    expect(measurement).toMatchObject({ ok: false, reason: 'insufficient_voicing' });
    expect(measurement.coverage).toBeLessThan(0.6);
    expect(compareTokens(measurement, measurement).ok).toBe(false);
  });
});
