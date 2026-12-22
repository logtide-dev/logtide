/** What a detector did while in test, in a sentence. */
import type { SigmaRuleTestSummary } from '@logtide/shared';
import { formatDateShort } from '$lib/utils/datetime';

const n = (v: number) => v.toLocaleString('en-US');

export function testSentence(summary: SigmaRuleTestSummary, opensIncident: boolean): string {
  const found = `In test it found ${n(summary.detections)} ${summary.detections === 1 ? 'detection' : 'detections'} since ${formatDateShort(summary.countedFrom)}.`;
  if (!opensIncident) return found;
  const incidents = `${summary.incidentsAtLeast ? 'at least ' : ''}${n(summary.incidents)} ${summary.incidents === 1 ? 'incident' : 'incidents'}`;
  return `${found} In Production those would have opened ${incidents}.`;
}
