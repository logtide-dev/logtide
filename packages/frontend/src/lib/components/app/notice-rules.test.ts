import { describe, it, expect } from 'vitest';

// The rule is written in Notice.svelte: one look for a notice, buttons for actions.
const sources = import.meta.glob(['/src/**/*.svelte', '!/src/**/*.harness.svelte'], {
  query: '?raw',
  import: 'default',
  eager: true,
}) as Record<string, string>;

/** Redone on their own branches: a file leaves this list once its page uses Notice. */
const BEING_REDONE = [
  '/src/lib/components/detectors/DecisionsPanel.svelte',
  '/src/lib/components/detectors/DetectorExceptions.svelte',
  '/src/lib/components/detectors/TestResults.svelte',
  '/src/lib/components/detectors/VolumeStatus.svelte',
  '/src/lib/components/siem/rules/RuleSamplesPanel.svelte',
  '/src/lib/components/siem/rules/RuleTuningCard.svelte',
  '/src/lib/components/siem/rules/RuleVersionsPanel.svelte',
  '/src/lib/components/siem/rules/WebhookAddressNotice.svelte',
  '/src/routes/dashboard/security/detectors/[id]/+page.svelte',
  '/src/routes/dashboard/security/entities/detail/+page.svelte',
  '/src/routes/dashboard/security/rules/[id]/+page.svelte',
];

/** The error of a span is shown data, not a notice. */
const NOT_NOTICES = ['/src/lib/components/traces/SpanDetailPanel.svelte', '/src/lib/components/exceptions/ExceptionDetailsDialog.svelte'];

function offenders(test: (source: string) => boolean, allowed: string[] = []): string[] {
  return Object.entries(sources)
    .filter(([file, source]) => !BEING_REDONE.includes(file) && !allowed.includes(file) && test(source))
    .map(([file]) => file)
    .sort();
}

/** Class lists of a block that is tinted and padded like a notice. Pills and rows are not. */
function handMadeBoxes(source: string): boolean {
  return [...source.matchAll(/<(?:div|p|section)\b[^>]*?class="([^"]*)"/g)].some(
    ([, classes]) =>
      /\bbg-(?:warning|destructive|info|success|amber-500|red-500|emerald-500)\/(?:\d+|\[)/.test(classes) &&
      /(?:^|\s)rounded(?:-md|-lg)?(?:\s|$)/.test(classes) &&
      /(?:^|\s)(?:p-[2-4]|py-[23])(?:\s|$)/.test(classes),
  );
}

describe('notice rules', () => {
  it('scans the app', () => {
    expect(Object.keys(sources).length).toBeGreaterThan(300);
  });

  it('draws no notice by hand', () => {
    expect(offenders(handMadeBoxes, NOT_NOTICES)).toEqual([]);
  });

  it('uses ui/alert only through Notice', () => {
    expect(offenders((s) => /components\/ui\/alert['"]/.test(s), ['/src/lib/components/app/Notice.svelte'])).toEqual([]);
  });

  it('dresses no action as an underlined word', () => {
    // A button always underlined; one that underlines on hover is a name in a list.
    expect(offenders((s) => /<button\b[^>]*?class="(?:[^"]*\s)?underline(?:\s[^"]*)?"/.test(s))).toEqual([]);
    // The foot of the bell menu is a row of its own.
    expect(offenders((s) => /<Button\b[^>]*?variant="link"/.test(s), ['/src/lib/components/NotificationBell.svelte'])).toEqual([]);
  });

  it('knows a hand made box when it sees one', () => {
    expect(handMadeBoxes('<p role="status" class="rounded-md border border-warning/50 bg-warning/10 px-3 py-2">')).toBe(true);
    expect(handMadeBoxes('<span class="rounded-full bg-warning/10 px-2 py-0.5">')).toBe(false);
  });
});
