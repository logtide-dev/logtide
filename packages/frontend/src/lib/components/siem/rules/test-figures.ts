import type { SigmaRuleTestSummary } from '@logtide/shared';

const DAY_MS = 86_400_000;
/** Matches made in test are kept this long. */
const KEPT_DAYS = 30;

const n = (value: number) => value.toLocaleString('en-US');
const plural = (value: number, one: string, many = `${one}s`) => `${n(value)} ${value === 1 ? one : many}`;

/** What a rule did in test, in words. */
export function testFigures(summary: SigmaRuleTestSummary, now = Date.now()) {
  const days = summary.since ? Math.floor((now - Date.parse(summary.since)) / DAY_MS) : null;
  const inTest =
    summary.state !== 'test'
      ? 'Not in test now'
      : days === null
        ? 'Since before this was recorded'
        : days < 1
          ? 'For less than a day'
          : `For ${plural(days, 'day')}`;
  // Older matches are not kept: without them "never" cannot be said.
  const cut = days === null || days > KEPT_DAYS;
  const matches =
    summary.detections > 0
      ? `${plural(summary.detections, 'match', 'matches')}${cut ? ` in the last ${KEPT_DAYS} days` : ''}`
      : cut
        ? `No match in the last ${KEPT_DAYS} days`
        : 'It never matched in test';
  const incidents = `${summary.incidentsAtLeast ? 'At least ' : ''}${plural(summary.incidents, 'incident')} would have been opened`;
  return { inTest, matches, incidents };
}

/** The same in one line, for the page of a rule in test. */
export function testLine(summary: SigmaRuleTestSummary, now = Date.now()): string {
  const { inTest, matches, incidents } = testFigures(summary, now);
  const small = (text: string) => text.charAt(0).toLowerCase() + text.slice(1);
  if (summary.detections === 0) return `In test ${small(inTest)}: ${matches.startsWith('No') ? small(matches) : 'no match yet'}.`;
  const services = summary.services.map((s) => `${s.service} (${n(s.detections)})`).join(', ');
  return `In test ${small(inTest)}: ${matches}${services ? ` in ${services}` : ''}. ${incidents}.`;
}
