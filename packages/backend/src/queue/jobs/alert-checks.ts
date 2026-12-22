import { WITHHELD_NAME, withoutNames } from '@logtide/shared';
import { db } from '../../database/connection.js';
import { formatEmailDate, generateAlertChecksEmail, getFrontendUrl } from '../../lib/email-templates.js';
import { countToldFailing, forgetChecksMessage } from '../../modules/alerts/rule-health.js';
import type { AlertChecksNotificationData } from '../../modules/alerts/types.js';
import { hiddenNames } from '../../modules/incidents/hidden-names.js';
import { restrictedAlertRules } from '../../modules/incidents/outgoing.js';
import { notifyMessagingTargets, notifyOnCallTargets, type OnCallNotify } from '../../modules/notification-channels/dispatch.js';
import { notificationChannelsService } from '../../modules/notification-channels/index.js';
import type { NotificationChannel } from '@logtide/shared';
import {
  resolveChannelsForEvent,
  resolveFallbackEmails,
  toDeliveryTargets,
  destinationTag,
  type DeliveryTargets,
} from '../../modules/notification-channels/resolver.js';
import { notificationsService } from '../../modules/notifications/index.js';
import { buildEnvelope, webhookDispatcher } from '../../modules/webhooks/index.js';

/*
 * Tells the people who receive an alert that its rule cannot be evaluated, and that it
 * can again. One message per destination, whatever the number of rules:
 * - in-app for every member and email, webhook or message (Telegram, Pushover, ntfy) to the
 *   destinations of each rule (its channels, else the defaults of the organization, else owners and admins);
 * - webhooks as the generic `channel.notification`, with `event` and `rules` in the data;
 * - PagerDuty and Jira Service Management as one low severity incident per organization. When no
 *   rule fails any more it is closed on every on-call channel: the rule that opened it on one may have recovered, been
 *   turned off or changed its channels before the last one did. A resolve of nothing is ignored.
 * Outside the app a rule whose last incident is TLP:RED has no name, no error and no state,
 * and the others lose the names a RED incident is about.
 */

type CheckedRule = AlertChecksNotificationData['rules'][number];
type SendMail = (mail: { to: string[]; subject: string; text: string; html: string }) => Promise<void>;

const ALERTS_PATH = '/dashboard/alerts';
const MAX_LISTED = 20;
/**
 * Messages can lie in the queue while an older version runs, which does not read it. After
 * this long they say nothing true any more.
 */
const TOO_OLD_MS = 60 * 60_000;
/** For the TLP label: a rule, not an incident. Names are cut before. */
const ABOUT_NO_INCIDENT = {};

/** A destination and the rules that go there. */
interface Destination<T> {
  target: T;
  rules: CheckedRule[];
}

function add<T>(destinations: Map<string, Destination<T>>, key: string, target: T, rule: CheckedRule): void {
  const known = destinations.get(key);
  if (!known) destinations.set(key, { target, rules: [rule] });
  else if (!known.rules.includes(rule)) known.rules.push(rule);
}

export interface ChecksCopy {
  title: string;
  message: string;
  lines: string[];
}

export function checksCopy(kind: AlertChecksNotificationData['kind'], rules: CheckedRule[]): ChecksCopy {
  const one = rules.length === 1 ? rules[0] : null;
  if (kind !== 'checks_failing') {
    return {
      title: one ? `Alert rule is checked again: ${one.name}` : `${rules.length} alert rules are checked again`,
      message: one ? 'The rule works again and can fire as usual.' : 'These rules work again and can fire as usual.',
      lines: listed(rules, (rule) => rule.name),
    };
  }
  const firing = rules.some((rule) => rule.firing);
  return {
    title: one ? `Alert rule cannot be checked: ${one.name}` : `${rules.length} alert rules cannot be checked`,
    message:
      (one
        ? `Its query has been failing since ${formatEmailDate(new Date(one.since ?? Date.now()))}, so the rule cannot fire. ${one.error ?? ''}`.trim()
        : 'Their queries have been failing for a while, so these rules cannot fire.') +
      (firing
        ? one
          ? ' It was firing at the last check that worked and stays so until it can be checked.'
          : ' Those that were firing stay so until they can be checked.'
        : ''),
    lines: listed(rules, (rule) => `${rule.name}: ${rule.error ?? 'the query failed'}`),
  };
}

function listed(rules: CheckedRule[], line: (rule: CheckedRule) => string): string[] {
  const lines = rules.slice(0, MAX_LISTED).map(line);
  if (rules.length > MAX_LISTED) lines.push(`and ${rules.length - MAX_LISTED} more`);
  return lines;
}

const inOneText = (copy: ChecksCopy, rules: CheckedRule[]) =>
  rules.length === 1 ? copy.message : [copy.message, ...copy.lines].join('\n');

const incidentKey = (organizationId: string) => `alert-checks:${organizationId}`;

/** The rules as they may leave: without the names a restricted incident hides. */
async function outsideView(organizationId: string, rules: CheckedRule[]): Promise<CheckedRule[]> {
  const red = await restrictedAlertRules(organizationId, rules.map((rule) => rule.id));
  const names = await hiddenNames(organizationId, rules.flatMap((rule) => [rule.name, rule.error]));
  return rules.map((rule) =>
    red.has(rule.id)
      ? { ...rule, name: WITHHELD_NAME, error: null, firing: false }
      : { ...rule, name: withoutNames(rule.name, names), error: rule.error && withoutNames(rule.error, names) }
  );
}

/** The one on-call incident of an organization; `rules` as they may leave (outsideView). */
function onCallMessage(
  organizationId: string,
  kind: AlertChecksNotificationData['kind'],
  rules: CheckedRule[]
): Omit<OnCallNotify, 'about'> {
  const copy = checksCopy(kind, rules);
  return {
    organizationId,
    action: kind === 'checks_failing' ? 'trigger' : 'resolve',
    dedupKey: incidentKey(organizationId),
    eventType: 'channel.notification',
    summary: copy.title,
    severity: 'low',
    link: `${getFrontendUrl()}${ALERTS_PATH}`,
    details: { message: inOneText(copy, rules), rules: copy.lines },
  };
}

/** Closes the incident on every on-call channel of the organization. */
async function closeIncident(
  organizationId: string,
  kind: 'checks_recovered' | 'checks_stopped',
  rules: CheckedRule[]
): Promise<void> {
  const all = await notificationChannelsService.getChannels(organizationId, { enabledOnly: true });
  await notifyOnCallTargets(toDeliveryTargets(all).onCall, {
    about: ABOUT_NO_INCIDENT,
    ...onCallMessage(organizationId, kind, rules),
  });
}

/** Tells nobody. Rules that still fail are told anew, and an incident nothing justifies any more is closed. */
async function dropOld(data: AlertChecksNotificationData): Promise<void> {
  console.warn(`Alert checks message of ${data.offered_at} is too old, not sent`);
  await forgetChecksMessage(data);
  if (data.kind === 'checks_failing' || (await countToldFailing(data.organization_id)) > 0) return;
  await closeIncident(data.organization_id, data.kind, await outsideView(data.organization_id, data.rules));
}

export async function processAlertChecks(data: AlertChecksNotificationData, sendMail: SendMail): Promise<void> {
  const organizationId = data.organization_id;
  const organization = await db
    .selectFrom('organizations')
    .select(['id', 'name'])
    .where('id', '=', organizationId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  // Queued before the organization was deleted: nobody is left to tell.
  if (!organization) return;

  if (Date.now() - Date.parse(data.offered_at) > TOO_OLD_MS) {
    await dropOld(data);
    return;
  }

  const emails = new Map<string, Destination<string>>();
  const webhooks = new Map<string, Destination<DeliveryTargets['webhooks'][number]>>();
  const messaging = new Map<string, Destination<DeliveryTargets['messaging'][number]>>();
  const onCall = new Map<string, Destination<DeliveryTargets['onCall'][number]>>();
  const channelsByRule = await notificationChannelsService.getChannelsForAlertRules(
    data.rules.map((rule) => rule.id),
    organizationId
  );
  const outside = await outsideView(organizationId, data.rules);
  const reached: NotificationChannel[] = [];
  for (const rule of outside) {
    const routing = await resolveChannelsForEvent({
      organizationId,
      eventType: 'alert',
      explicitChannels: channelsByRule.get(rule.id) ?? [],
    });
    reached.push(...routing.channels.filter((channel) => channel.enabled));
    const targets = toDeliveryTargets(routing.channels.filter((channel) => channel.enabled));
    const recipients = routing.fallback ? await resolveFallbackEmails(organizationId) : targets.emailRecipients;
    for (const email of recipients) add(emails, email.toLowerCase(), email, rule);
    for (const webhook of targets.webhooks) add(webhooks, webhook.url, webhook, rule);
    for (const target of targets.messaging) add(messaging, target.channelId, target, rule);
    for (const target of targets.onCall) add(onCall, target.routingKey ?? target.channelId, target, rule);
  }

  const link = `${getFrontendUrl()}${ALERTS_PATH}`;
  const attempt = async (what: string, send: () => Promise<unknown>) => {
    try {
      await send();
    } catch (error) {
      console.error(`Alert checks notification, ${what} failed:`, error instanceof Error ? error.message : error);
    }
  };

  const failing = data.kind === 'checks_failing';
  const action = failing ? 'trigger' : 'resolve';
  const dedupKey = incidentKey(organizationId);
  if (data.kind === 'checks_failing') {
    for (const { target, rules } of onCall.values()) {
      await notifyOnCallTargets([target], { about: ABOUT_NO_INCIDENT, ...onCallMessage(organizationId, data.kind, rules) });
    }
  } else if (data.still_failing === 0) {
    await closeIncident(organizationId, data.kind, outside);
  }
  if (data.kind === 'checks_stopped') return;

  await attempt('in-app', () => tellMembers(data));

  // The same rules go out as one email.
  const mails = new Map<string, Destination<string[]>>();
  for (const { target, rules } of emails.values()) {
    const key = rules.map((rule) => rule.id).join();
    const mail = mails.get(key);
    if (mail) mail.target.push(target);
    else mails.set(key, { target: [target], rules });
  }
  for (const { target, rules } of mails.values()) {
    const copy = checksCopy(data.kind, rules);
    const { html, text } = generateAlertChecksEmail({
      ...copy,
      failing,
      lines: rules.length === 1 ? [] : copy.lines,
      organizationName: organization.name,
      link,
    });
    const tag = destinationTag(reached, [target]);
    await attempt('email', () => sendMail({ ...tag, to: target, subject: `[Alert] ${copy.title}`, text, html }));
  }

  for (const { target, rules } of messaging.values()) {
    const copy = checksCopy(data.kind, rules);
    await notifyMessagingTargets([target], {
      organizationId,
      about: ABOUT_NO_INCIDENT,
      eventType: 'channel.notification',
      eventKey: `alert-checks:${organizationId}:${data.kind}:${data.at}`,
      message: {
        title: copy.title,
        body: inOneText(copy, rules),
        severity: 'medium',
        link,
        action,
        // The last recovery retires a failure message that is still being retried. One for some
        // of the rules must not: that message also tells about the others, which still fail.
        dedupKey: failing || data.still_failing === 0 ? dedupKey : `${dedupKey}:${data.at}`,
        occurredAt: data.at,
      },
    });
  }

  for (const { target, rules } of webhooks.values()) {
    const copy = checksCopy(data.kind, rules);
    await attempt('webhook', () =>
      webhookDispatcher.enqueue({
        url: target.url,
        organizationId,
        about: ABOUT_NO_INCIDENT,
        eventType: 'channel.notification',
        eventId: `alert-checks:${organizationId}:${data.kind}:${data.at}:${target.url}`,
        channelId: target.channelId,
        method: target.method,
        headers: target.headers,
        payload: buildEnvelope({
          type: 'channel.notification',
          organizationId,
          projectId: null,
          data: {
            event: failing ? 'alert.checks_failing' : 'alert.checks_recovered',
            title: copy.title,
            message: inOneText(copy, rules),
            severity: failing ? 'medium' : 'low',
            organization: { id: organization.id, name: organization.name },
            link,
            rules: rules.map((rule) => ({
              alert_rule_id: rule.id,
              alert_name: rule.name,
              alert_type: rule.alert_type,
              project_id: rule.project_id,
              failing_since: rule.since,
              error: rule.error,
            })),
          },
        }),
      })
    );
  }
}

async function tellMembers(data: AlertChecksNotificationData): Promise<void> {
  const members = await db
    .selectFrom('organization_members')
    .select('user_id')
    .where('organization_id', '=', data.organization_id)
    .execute();
  const copy = checksCopy(data.kind, data.rules);
  // notifications.title is VARCHAR(255).
  const title = copy.title.length <= 255 ? copy.title : `${copy.title.slice(0, 252)}...`;
  await Promise.all(
    members.map(({ user_id }) =>
      notificationsService.createNotification({
        userId: user_id,
        type: 'alert',
        title,
        message: inOneText(copy, data.rules),
        organizationId: data.organization_id,
        metadata: {
          kind: data.kind,
          alertRuleIds: data.rules.map((rule) => rule.id),
          // The app opens this path on click.
          link: ALERTS_PATH,
        },
      })
    )
  );
}
