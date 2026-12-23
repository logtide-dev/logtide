import type { ExceptionCondition, ExceptionEstimate, FalsePositiveProposal, SigmaException } from '@logtide/shared';
import { EXCEPTION_ENTITY_FIELDS, EXCEPTION_DAYS } from '@logtide/shared';
import { context } from '@logtide/shared/context';
import { db } from '../../database/connection.js';
import { assertWithinLimit, withLimitLock } from '../../capabilities/index.js';
import { matchesException } from '../sigma/exceptions.js';
import { sigmaExceptionsService, type CreateExceptionInput } from '../sigma/exceptions-service.js';
import { summarizeIncident } from './detections-query.js';
import { fromSources } from './detection-source.js';
import { meetsEveryLog } from './attack/coverage-service.js';
import { addressKind, addressMatcher, parseRange } from './grouping/address.js';
import { loadEntityContext } from './grouping/context.js';
import { isProviderAddress } from './grouping/proxies.js';
import { DAY_MS } from './grouping/thresholds.js';

const ESTIMATE_DAYS = 30;
const ESTIMATE_ROWS = 5_000;
/** An exception lists at most this many addresses or users by itself. */
const PROPOSED_VALUES = 10;
export const PROPOSED_RULES = 20;

/**
 * Creates an exception within the limit of the plan (CapabilityError past it).
 * Every way to make one goes through here, so all have the same end:
 * EXCEPTION_DAYS from now when nothing is said, never only for an explicit null.
 */
export async function createExceptionChecked(
  input: Omit<CreateExceptionInput, 'expiresAt'> & { expiresAt?: string | null }
): Promise<SigmaException> {
  const { organizationId, ruleId } = input;
  const expiresAt =
    input.expiresAt === undefined ? new Date(Date.now() + EXCEPTION_DAYS * DAY_MS).toISOString() : (input.expiresAt ?? undefined);
  return withLimitLock(organizationId, 'sigma.exceptions.max_per_rule', async () => {
    await context.runAsSystem('sigma:exception-limit-check', () =>
      context.with({ organizationId }, async () => {
        await assertWithinLimit(
          'sigma.exceptions.max_per_rule',
          await sigmaExceptionsService.countForRule(ruleId, organizationId)
        );
      })
    );
    return sigmaExceptionsService.create({ ...input, expiresAt });
  });
}

/** Wider ranges hold a large part of the internet. The same limits as for proxies. */
const WIDEST = { v4: 8, v6: 16 };

function meetsNearlyEverything(condition: ExceptionCondition): boolean {
  if (meetsEveryLog(condition)) return true;
  if (condition.operator === 'contains') return condition.values.some((v) => v.trim().length < 2);
  if (condition.operator !== 'cidr') return false;
  return condition.values.some((value) => {
    const range = parseRange(value);
    return range !== null && range.prefix < (range.address.includes(':') ? WIDEST.v6 : WIDEST.v4);
  });
}

/** True when no condition narrows anything: such an exception would switch the rule off without saying so. */
export function ignoresEverything(conditions: ExceptionCondition[]): boolean {
  return conditions.every(meetsNearlyEverything);
}

/** Compares the conditions with what is stored of the newest detections of a rule. */
export async function estimateException(
  organizationId: string,
  ruleId: string,
  conditions: ExceptionCondition[]
): Promise<ExceptionEstimate> {
  // A rule or detector in test is tuned on what it found in test.
  const stateIn = (table: 'sigma_rules' | 'detectors') =>
    db.selectFrom(table).select('state').where('organization_id', '=', organizationId).where('id', '=', ruleId).executeTakeFirst();
  const rule = (await stateIn('sigma_rules')) ?? (await stateIn('detectors'));
  const rows = await db
    .selectFrom(rule?.state === 'test' ? 'test_detections' : 'detection_events')
    .select(['service', 'log_level', 'log_message', 'trace_id', 'matched_fields', 'entities', 'detector_id'])
    .where('organization_id', '=', organizationId)
    .where(fromSources([ruleId]))
    .where('time', '>=', new Date(Date.now() - ESTIMATE_DAYS * DAY_MS))
    .orderBy('time', 'desc')
    .limit(ESTIMATE_ROWS + 1)
    .execute();
  const compared = rows.slice(0, ESTIMATE_ROWS);
  const entityFields = new Set<string>(EXCEPTION_ENTITY_FIELDS);

  let excluded = 0;
  let unknown = 0;
  for (const row of compared) {
    const stored: Record<string, unknown> = {
      ...row.matched_fields,
      service: row.service,
      level: row.log_level,
      message: row.log_message,
      trace_id: row.trace_id,
    };
    const scope = row.entities ? { entities: row.entities, either: row.detector_id !== null } : undefined;
    if (matchesException(stored, { conditions }, scope)) excluded++;
    else if (conditions.some((c) => !entityFields.has(c.field) && !(c.field in stored))) unknown++;
  }
  return { scanned: compared.length, excluded, unknown, truncated: rows.length > ESTIMATE_ROWS, days: ESTIMATE_DAYS };
}

/** Who the detections of a rule in an incident are about: the entity each is grouped by, most seen first. */
async function primariesOf(organizationId: string, incidentId: string, ruleId: string) {
  return db
    .selectFrom('detection_events')
    .select(['primary_entity_type as type', 'primary_entity_value as value'])
    .where('organization_id', '=', organizationId)
    .where('incident_id', '=', incidentId)
    .where(fromSources([ruleId]))
    .where('primary_entity_type', 'is not', null)
    .where('primary_entity_value', 'is not', null)
    .groupBy(['primary_entity_type', 'primary_entity_value'])
    .orderBy((eb) => eb.fn.countAll(), 'desc')
    .limit(PROPOSED_VALUES + 1)
    .execute();
}

/**
 * The narrowest exception for these entities: the public addresses the
 * detections are about, nothing else found in the logs. Whatever many can
 * share would silence the rule for all of them, so it is left to the analyst:
 * a proxy, a private address, a host, a service, and a user, whose name
 * (root) anybody can try. Only a detector looks at one user at a time.
 */
export function proposedConditions(
  primaries: { type: string | null; value: string | null }[],
  opts: { detector: boolean; isProxy: (address: string) => boolean }
): Pick<FalsePositiveProposal, 'conditions' | 'noProposal'> {
  if (primaries.length > PROPOSED_VALUES) return { conditions: [], noProposal: 'many' };
  const valuesOf = (type: string) => primaries.filter((p) => p.type === type).map((p) => p.value!);
  const addresses = valuesOf('ip').filter((a) => addressKind(a) === 'public' && !opts.isProxy(a));
  if (addresses.length > 0) {
    return { conditions: [{ field: 'entity.ip', operator: 'in', values: addresses }], noProposal: null };
  }
  const users = opts.detector ? valuesOf('user') : [];
  if (users.length > 0) return { conditions: [{ field: 'entity.user', operator: 'in', values: users }], noProposal: null };
  return { conditions: [], noProposal: 'shared' };
}

/** One narrow exception per rule of the incident, when there is one. */
export async function proposeExceptions(organizationId: string, incidentId: string): Promise<FalsePositiveProposal[]> {
  const summary = await summarizeIncident(organizationId, incidentId);
  const proposals: FalsePositiveProposal[] = [];
  const proxies = addressMatcher((await loadEntityContext(organizationId, null)).proxies);
  const isProxy = (address: string) => proxies.has(address) || isProviderAddress(address);
  for (const rule of summary.rules.slice(0, PROPOSED_RULES)) {
    const { services, entities } = await summarizeIncident(organizationId, incidentId, { ruleId: rule.ruleId });
    const { conditions, noProposal } = proposedConditions(await primariesOf(organizationId, incidentId, rule.ruleId), {
      detector: rule.sourceKind === 'detector',
      isProxy,
    });
    proposals.push({
      ruleId: rule.ruleId,
      ruleTitle: rule.title,
      count: rule.count,
      deleted: rule.deleted,
      services,
      entities,
      conditions,
      noProposal,
      estimate: rule.deleted || conditions.length === 0 ? null : await estimateException(organizationId, rule.ruleId, conditions),
    });
  }
  return proposals;
}

export interface FalsePositiveException {
  ruleId: string;
  conditions: ExceptionCondition[];
  reason?: string;
  expiresAt?: string | null;
}

/**
 * Creates the exceptions the analyst confirmed, all of them or none. `then`
 * changes the incident; when it fails the exceptions go away again.
 */
export async function withExceptions<T>(
  organizationId: string,
  userId: string,
  wanted: FalsePositiveException[],
  then: (created: SigmaException[]) => Promise<T>
): Promise<T> {
  const created: SigmaException[] = [];
  try {
    for (const exception of wanted) {
      created.push(await createExceptionChecked({ ...exception, organizationId, userId }));
    }
    return await then(created);
  } catch (error) {
    for (const exception of created) {
      await sigmaExceptionsService.remove(exception.id, exception.ruleId, organizationId).catch((cause) => {
        console.error(`[Siem] Exception ${exception.id} not rolled back:`, cause);
      });
    }
    throw error;
  }
}
