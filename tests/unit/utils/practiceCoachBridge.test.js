import { describe, it, expect } from 'vitest';
import { practiceCoachPayload } from '../../../src/utils/practiceCoachBridge.js';

const summary = {
  currentCardId: 'anchor-ab', quality: 'ok', effort: 'easy', preference: 'B',
  goalFit: 'closer', intent: 'continue', completedRounds: 1,
  evidence: { targetId: 'di4', clips: ['A', 'B'], pitchDirection: 'uncalibrated', deltaSt: 1.5 },
};
const selection = { action: 'transfer', cardId: 'transfer-read' };
const round = { mode: 'practice_coach', trigger: 'round-complete', summary, eligibleChoices: [selection] };

describe('practice recorder and signed API boundary', () => {
  it('sends only the same-word summary and permitted action fields', () => {
    const extras = { ...round, profile: 'private', summary: {
      ...summary, audio: new Uint8Array([1, 2]), notes: 'private',
      evidence: { ...summary.evidence, file: 'recording.wav' },
    }, eligibleChoices: [{ ...selection, other: 'private' }] };
    expect(practiceCoachPayload(extras)).toEqual(round);
  });

  it('never sends a playback or slider event or measurements outside the contract', () => {
    expect(practiceCoachPayload({ ...round, trigger: 'play-A' })).toBeNull();
    for (const evidence of [{ ...summary.evidence, targetId: 'unknown' },
      { ...summary.evidence, clips: ['A', 'C'] }, { ...summary.evidence, deltaSt: Infinity }]) {
      expect(practiceCoachPayload({ ...round, summary: { ...summary, evidence } })).toBeNull();
    }
  });
});
