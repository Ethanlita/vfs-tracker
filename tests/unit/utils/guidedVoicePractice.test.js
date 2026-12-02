import { describe, expect, it } from 'vitest';
import { intervals, modeOf, onsetRiseMs, pitchError, pitchTarget, stepPitch } from '../../../src/utils/guidedVoicePractice.js';

describe('relative scale guidance', () => {
  it('uses the recorded comfortable reference and reports signed semitones', () => {
    expect(intervals('up')).toEqual([0,2,4]); expect(intervals('down')).toEqual([0,-2,-4]);
    expect(pitchTarget(185,0)).toBe(185);
    expect(pitchError(185, pitchTarget(185,-2))).toBeCloseTo(2,1);
    expect(pitchError(185, pitchTarget(185,2))).toBeCloseTo(-2,1);
    expect(stepPitch({analysis:{summary:{medianF0Hz:185},quality:{usable:true,pitchComparable:false}}})).toBeNull();
    expect(pitchTarget(null,2)).toBeNull(); expect(pitchError(null,185)).toBeNull();
    expect(modeOf({id:'closure'})).toBe('onset');
  });
});
describe('onset envelope proxy', () => {
  const rate=16000;
  function ramp(milliseconds,lead=.2) {
    return Float32Array.from({length:rate},(_,i)=>{
      const t=i/rate-lead;
      return t<0 ? 0 : .3*Math.sin(2*Math.PI*200*t)*Math.min(1,t/(milliseconds/1000));
    });
  }
  it('distinguishes two amplitude ramps without claiming a laryngeal measurement', () => {
    const steep=onsetRiseMs(ramp(25),rate), gradual=onsetRiseMs(ramp(120),rate);
    expect(steep).toBeGreaterThanOrEqual(5);
    expect(gradual).toBeGreaterThan(steep+45);
    expect(gradual%5).toBe(0);
  });
  it('returns missing for silence, a short clip or a loud start', () => {
    expect(onsetRiseMs(new Float32Array(rate),rate)).toBeNull();
    expect(onsetRiseMs(new Float32Array(50),rate)).toBeNull();
    expect(onsetRiseMs(ramp(1,0),rate)).toBeNull();
  });
});
