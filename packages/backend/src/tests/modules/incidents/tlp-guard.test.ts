/**
 * A new way out of LogTide has to declare itself here. No database: this reads
 * the sources.
 */
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BACKEND = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const FRONTEND = path.resolve(BACKEND, '../../frontend/src');

/** Calls that send something out, or build a file or an issue that leaves. */
const WAY_OUT =
  /\bsendMail\(|webhookDispatcher\s*\.\s*(enqueue|deliverOnce)|\bdeliverOnce\(|\bnotifyOnCall(Targets)?\(|\bnotifyMessaging(Targets)?\(|\bdispatchAlertEnvelope\(|\bsafeFetch\(|\.\s*sendToChannels\(|content-disposition|text\/csv|\.createIssue\(/;

/** Can carry an incident: must go through the TLP label. */
const GUARDED: Record<string, RegExp> = {
  'queue/jobs/incident-notification.ts': /restrictedIncident\(/,
  'queue/jobs/alert-notification.ts': /restrictedIncident\(/,
  // About rules that cannot be checked; it hides which one a RED incident comes from.
  'queue/jobs/alert-checks.ts': /restrictedAlertRules\(/,
  'queue/jobs/monitor-notification.ts': /restrictedIncident\(/,
  'queue/jobs/domain-expiry-notification.ts': /restrictedIncident\(/,
  'queue/jobs/webhook-delivery.ts': /restrictStored\(/,
  'modules/hardware/notifier.ts': /restrictedIncident\(/,
  'modules/siem/detectors/travel/service.ts': /restrictedIncident\(/,
  'modules/siem/detectors/volume/notify.ts': /restrictedIncident\(/,
  'modules/webhooks/dispatcher.ts': /restrictDelivery\(/,
  // Passes `about` to the dispatcher.
  'modules/notification-channels/dispatch.ts': /about: event\.about/,
  'modules/digests/generator.ts': /DETECTION_UNRESTRICTED/,
  'modules/incidents/routes.ts': /incidentsCsv\(/,
};

/** Sends nothing about incidents, and why. */
const NOT_ABOUT_INCIDENTS: Record<string, string> = {
  'capabilities/quota-notifier.ts': 'usage quotas',
  'lib/mailer.ts': 'transport of account and public emails, and the test email of the admin',
  'extensions/runtime.ts': 'hands the fetch guard to extensions',
  'modules/ai-prices/download.ts': 'download',
  'modules/auth/sign-in-notice.ts': 'account email: failed sign-ins to the own account, a fixed text',
  'modules/audit-log/routes.ts': 'audit entries: ids and actions, no incident content',
  'modules/compliance/routes.ts': 'evidence per control: rule names and counts, no incident content',
  'modules/siem/coverage-routes.ts': 'the ATT&CK layer: techniques, rule names and counts',
  'modules/integrations/error-issues.ts': 'issue text of error groups',
  'modules/integrations/trackers/http.ts': 'transport of the trackers',
  'modules/monitoring/checker.ts': 'runs monitor checks',
  'modules/sigma/rule-routes.ts': 'exports of detection rules and of sync results: rule text, no incident content',
  'modules/monitoring/domain-expiry/resolve.ts': 'registry lookups',
  'modules/monitoring/subscribers.ts': 'status page subscriptions',
  'modules/notification-channels/providers/email-provider.ts': 'transport, used by the channel test',
  'modules/notification-channels/providers/pagerduty-provider.ts': 'transport, used by the channel test',
  'modules/notification-channels/providers/webhook-provider.ts': 'transport, used by the channel test',
  'modules/notification-channels/service.ts': 'transport: hands a message to the providers',
  'modules/notification-channels/render.ts': 'sends what the delivery job hands it, already restricted',
  'modules/project-health/notifier.ts': 'project health issues',
  'modules/sigma/sources/git-http.ts': 'download of rule repositories',
  'modules/sigma/sources/sigmahq-releases.ts': 'download',
  'queue/jobs/sigma-notice-email.ts': 'rules the engine turned off or reads differently: names of rules',
  'modules/users/email-verification.ts': 'account email',
  'modules/users/password-reset.ts': 'account email',
  'modules/webhooks/routes.ts': 'replay, through the delivery job',
  'queue/jobs/error-notification.ts': 'error groups',
  'queue/jobs/invitation-email.ts': 'account email',
  'queue/jobs/monitor-status-subscribers.ts': 'public status updates, written by people for the public',
  'utils/ssrf-guard.ts': 'transport',
};

/** Frontend files that hand incident content to something outside the page. */
const FRONTEND_GUARDED: Record<string, RegExp> = {
  'lib/utils/siem.ts': /outgoingView\(/,
};

function sources(root: string): string[] {
  return (readdirSync(root, { recursive: true }) as string[])
    .map((f) => f.replace(/\\/g, '/'))
    .filter((f) => /\.(ts|svelte)$/.test(f) && !/(^|\/)(tests|test-stubs|node_modules)\/|\.(test|harness\.svelte)/.test(f));
}

const read = (root: string, file: string) => readFileSync(path.join(root, file), 'utf8');

/** The arguments of every call of `name`, parentheses balanced. */
function callsOf(source: string, name: RegExp): string[] {
  const calls: string[] = [];
  for (const match of source.matchAll(name)) {
    // The declaration of the function is not a call.
    if (/function\s+$/.test(source.slice(0, match.index))) continue;
    let depth = 1;
    let i = match.index + match[0].length;
    const start = i;
    for (; i < source.length && depth > 0; i++) {
      if (source[i] === '(') depth++;
      else if (source[i] === ')') depth--;
    }
    calls.push(source.slice(start, i));
  }
  return calls;
}

describe('every way out knows about TLP', () => {
  const ways = sources(BACKEND).filter((f) => WAY_OUT.test(read(BACKEND, f)));

  it('finds them', () => {
    expect(ways).toContain('queue/jobs/incident-notification.ts');
  });

  it('has each one declared', () => {
    const undeclared = ways.filter((f) => !(f in GUARDED) && !(f in NOT_ABOUT_INCIDENTS));
    // A new outlet: send it through modules/incidents/outgoing.ts and add it to GUARDED.
    expect(undeclared).toEqual([]);
  });

  it('has the guarded ones go through the label', () => {
    for (const [file, mark] of Object.entries(GUARDED)) {
      expect(mark.test(read(BACKEND, file)), file).toBe(true);
    }
  });

  it('has every email about a RED incident be the same one', () => {
    // The subject alone would tell something: one template, whoever sends it.
    const senders = ways.filter((f) => /\bsendMail\(/.test(read(BACKEND, f)));
    const worded = senders.filter(
      (f) =>
        (f in GUARDED || f === 'modules/notification-channels/providers/email-provider.ts') &&
        // A digest is about a period: RED incidents are only counted and linked in it.
        f !== 'modules/digests/generator.ts' &&
        // About the rules, not about an incident.
        f !== 'queue/jobs/alert-checks.ts'
    );
    expect(worded.length).toBeGreaterThan(5);
    expect(worded.filter((f) => !/generateRestrictedIncidentEmail\(/.test(read(BACKEND, f)))).toEqual([]);
    // Nobody writes that subject by hand.
    const byHand = sources(BACKEND).filter((f) => /An incident changed/.test(read(BACKEND, f)));
    expect(byHand).toEqual(['lib/email-templates.ts']);
    // Those that hand the message to the channel providers give them the cut one.
    const handing = Object.keys(GUARDED).filter((f) => /\.\s*sendToChannels\(/.test(read(BACKEND, f)));
    expect(handing.filter((f) => !/restrictedContext\(/.test(read(BACKEND, f)))).toEqual([]);
  });

  it('keeps incidents out of the ones declared as not about them', () => {
    const touching = Object.keys(NOT_ABOUT_INCIDENTS).filter((f) =>
      /modules\/incidents|incidentsService|selectFrom\('incidents|IncidentListItem/.test(read(BACKEND, f))
    );
    expect(touching).toEqual([]);
  });

  it('has every queued send of a guarded file say what it is about', () => {
    const silent: string[] = [];
    for (const file of Object.keys(GUARDED).filter((f) => /^(queue|modules\/hardware|modules\/siem)\//.test(f))) {
      const source = read(BACKEND, file);
      const calls = callsOf(
        source,
        /(?:webhookDispatcher\s*\.\s*enqueue|notifyOnCall(?:Targets)?|notifyMessaging(?:Targets)?|dispatchAlertEnvelope)\(/g
      );
      for (const call of calls) if (!/\babout\b/.test(call)) silent.push(`${file}: ${call.slice(0, 80)}`);
    }
    expect(silent).toEqual([]);
  });

  it('covers the report and the status page draft built in the browser', () => {
    const outside = sources(FRONTEND).filter((f) => {
      const source = read(FRONTEND, f);
      return /window\.open\(|new Blob\(|downloadFile\(|\.print\(\)/.test(source) && /\bIncident\b|incidentsAPI/.test(source);
    });
    expect(outside.filter((f) => !(f in FRONTEND_GUARDED) && f !== 'routes/dashboard/incidents/+page.svelte')).toEqual([]);
    for (const [file, mark] of Object.entries(FRONTEND_GUARDED)) expect(mark.test(read(FRONTEND, file)), file).toBe(true);
    expect(read(FRONTEND, 'lib/components/siem/incidents/incident-model.ts')).toMatch(/outgoingView\(/);
  });
});
