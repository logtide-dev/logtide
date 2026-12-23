import { db } from '../../database/index.js';
import { getConnection } from '../../queue/connection.js';
import { notificationsService } from '../notifications/service.js';
import { redactionLabel } from './masked-text.js';

/** What a rule does with the text of logs. */
export type RegexRuleKind = 'masking' | 'identifier';

const ONCE_IN_SECONDS = 24 * 3600;
const MAX_REMEMBERED = 5_000;
/** Notices given by this process, used where there is no Redis to share them. */
const given = new Map<string, number>();

const values = (count: number): string => (count === 1 ? '1 value' : `${count} values`);

function noticeOf(kind: RegexRuleKind, rule: string, count: number) {
  const advice = 'Make its pattern simpler, for example without a repeat inside another repeat.';
  if (kind === 'masking') {
    return {
      title: `Masking rule "${rule}" is too slow`,
      message:
        `The rule did not finish on ${values(count)} in time. To keep what they may hold private, they were ` +
        `stored as ${redactionLabel(rule)}, the rest of the data as usual. ${advice}`,
      link: '/dashboard/settings/pii-masking',
    };
  }
  return {
    title: `Identifier pattern "${rule}" is too slow`,
    message:
      `The pattern did not finish on ${values(count)} in time. The logs were stored, without the identifiers ` +
      `it would have found there. ${advice}`,
    link: '/dashboard/settings/identifiers',
  };
}

/** True for the first who asks in a day, over all the processes when they share a Redis. */
async function isDue(key: string): Promise<boolean> {
  const until = given.get(key);
  if (until !== undefined && Date.now() < until) return false;
  given.delete(key);
  if (given.size >= MAX_REMEMBERED) given.delete(given.keys().next().value!);
  given.set(key, Date.now() + ONCE_IN_SECONDS * 1000);
  const redis = getConnection();
  if (!redis || redis.status !== 'ready') return true;
  return (await redis.set(key, '1', 'EX', ONCE_IN_SECONDS, 'NX').catch(() => 'OK')) === 'OK';
}

/** Tells the owners and admins which rules did not finish, once a day for each rule. Never throws. */
export function notifySlowRules(organizationId: string, kind: RegexRuleKind, slow: Map<string, number>): void {
  for (const [rule, count] of slow) {
    notify(organizationId, kind, rule, count).catch((err) =>
      console.error('[SlowRules] Could not tell about a slow rule:', err instanceof Error ? err.name : err)
    );
  }
}

async function notify(organizationId: string, kind: RegexRuleKind, rule: string, count: number): Promise<void> {
  if (!(await isDue(`slow-rule:${organizationId}:${kind}:${rule}`))) return;
  console.warn(`[SlowRules] ${kind} rule "${rule}" of organization ${organizationId} did not finish on ${values(count)}`);
  const { title, message, link } = noticeOf(kind, rule, count);
  const members = await db
    .selectFrom('organization_members')
    .select('user_id')
    .where('organization_id', '=', organizationId)
    .where('role', 'in', ['owner', 'admin'])
    .execute();
  await Promise.all(
    members.map(({ user_id }) =>
      notificationsService.createNotification({ userId: user_id, type: 'system', title, message, organizationId, metadata: { link } })
    )
  );
}
