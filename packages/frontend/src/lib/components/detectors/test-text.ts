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

const DAY_MS = 86_400_000;

/** The same for the page of the detector: "Found 1 in 30 days, it would have opened 1 incident." */
export function testResult(summary: SigmaRuleTestSummary, opensIncident: boolean, now = Date.now()): string {
  const days = Math.max(1, Math.round((now - Date.parse(summary.countedFrom)) / DAY_MS));
  const time = days === 1 ? '1 day' : `${n(days)} days`;
  if (summary.detections === 0) return `Found nothing in ${time}: all may be well, or the logs it needs do not arrive.`;
  const found = `Found ${n(summary.detections)} in ${time}`;
  if (!opensIncident) return `${found}.`;
  return `${found}, it would have opened ${summary.incidentsAtLeast ? 'at least ' : ''}${n(summary.incidents)} ${summary.incidents === 1 ? 'incident' : 'incidents'}.`;
}
