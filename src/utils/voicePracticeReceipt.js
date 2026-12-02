import { selfReportText } from './guidedVoicePractice.js';

const finite = value => Number.isFinite(value) ? value : null;

export function buildVoicePracticeReceipt({eventId,title,notes,rows = []}) {
  const rounds = rows.filter(row => typeof row?.id === 'string').map(row => {
    const {summary,quality} = row.analysis || {};
    return {
      id:row.id, materialId:row.materialId, usable:quality?.usable === true,
      f0Hz:quality?.pitchComparable ? finite(summary?.medianF0Hz) : null,
      levelDbfs:finite(summary?.rmsDbfs), coverage:finite(quality?.voicedCoverage),
      durationSec:finite(row.analysis?.durationSec),
      selfReport:selfReportText(row.selfReport),
    };
  });
  return {eventId,title,notes,attemptIds:rounds.map(row=>row.id),rounds};
}
