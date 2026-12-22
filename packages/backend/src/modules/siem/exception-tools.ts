import type { ExceptionCondition, ExceptionEstimate, FalsePositiveProposal, SigmaException } from '@logtide/shared';
import { EXCEPTION_ENTITY_FIELDS } from '@logtide/shared';
import { context } from '@logtide/shared/context';
import { db } from '../../database/connection.js';
import { assertWithinLimit, withLimitLock } from '../../capabilities/index.js';
import { matchesException } from '../sigma/exceptions.js';
import { sigmaExceptionsService, type CreateExceptionInput } from '../sigma/exceptions-service.js';
import { summarizeIncident } from './detections-query.js';
import { fromSources } from './detection-source.js';
import { DAY_MS } from './grouping/thresholds.js';

const ESTIMATE_DAYS = 30;
const ESTIMATE_ROWS = 5_000;
/** An exception lists at most this many addresses, users or hosts by itself. */
const PROPOSED_VALUES = 10;
export const PROPOSED_RULES = 20;

/** Creates an exception within the limit of the plan (CapabilityError past it). */
export async function createExceptionChecked(input: CreateExceptionInput): Promise<SigmaException> {
  const { organizationId, ruleId } = input;
  return withLimitLock(organizationId, 'sigma.exceptions.max_per_rule', async () => {
    await context.runAsSystem('sigma:exception-limit-check', () =>
      context.with({ organizationId }, async () => {
        await assertWithinLimit(
          'sigma.exceptions.max_per_rule',
          await sigmaExceptionsService.countForRule(ruleId, organizationId)
        );
      })
    );
    return sigmaExceptionsService.create(input);
  });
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
    .select(['service', 'log_level', 'log_message', 'trace_id', 'matched_fields', 'entities'])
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
    if (matchesException(stored, { conditions }, row.entities ? { entities: row.entities } : undefined)) excluded++;
    else if (conditions.some((c) => !entityFields.has(c.field) && !(c.field in stored))) unknown++;
  }
  return { scanned: compared.length, excluded, unknown, truncated: rows.length > ESTIMATE_ROWS, days: ESTIMATE_DAYS };
}

/** One narrow exception per rule of the incident: its services, and its entities when they are few. */
export async function proposeExceptions(organizationId: string, incidentId: string): Promise<FalsePositiveProposal[]> {
  const summary = await summarizeIncident(organizationId, incidentId);
  const proposals: FalsePositiveProposal[] = [];
  for (const rule of summary.rules.slice(0, PROPOSED_RULES)) {
    const { services, entities } = await summarizeIncident(organizationId, incidentId, { ruleId: rule.ruleId });
    const conditions: ExceptionCondition[] = [];
    if (services.length > 0) {
      conditions.push({ field: 'service', operator: 'in', values: services.map((s) => s.name).slice(0, 50) });
    }
    for (const type of ['ip', 'user', 'host'] as const) {
      const values = entities.filter((e) => e.type === type).map((e) => e.value);
      if (values.length === 0 || values.length > PROPOSED_VALUES) continue;
      conditions.push({ field: `entity.${type}`, operator: 'in', values });
      break;
    }
    proposals.push({
      ruleId: rule.ruleId,
      ruleTitle: rule.title,
      count: rule.count,
      deleted: rule.deleted,
      services,
      entities,
      conditions,
      estimate: rule.deleted ? null : await estimateException(organizationId, rule.ruleId, conditions),
    });
  }
  return proposals;
}

export interface FalsePositiveException {
  ruleId: string;
  conditions: ExceptionCondition[];
  reason?: string;
  expiresAt?: string;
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
