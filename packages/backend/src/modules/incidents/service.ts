/**
 * Incidents service: the single incident store for every source (sigma,
 * alert, monitor, hardware, manual). Imports nothing from `queue/` or Fastify so that
 * worker code (alert evaluation, monitor checks) can import it directly.
 */
import {
  expressionBuilder,
  sql,
  type Expression,
  type Kysely,
  type SqlBool,
  type Transaction,
  type Updateable,
} from 'kysely';
import type {
  IncidentBulkResult,
  IncidentComment,
  IncidentHistoryEntry,
  IncidentListItem,
  IncidentPriority,
  IncidentSource,
  IncidentSourceEvent,
  IncidentSourceEventMetadata,
  IncidentStatus,
  Severity,
  Tlp,
} from '@logtide/shared';
import { db } from '../../database/connection.js';
import type { Database, IncidentsTable } from '../../database/types.js';
import { withIncidentActor } from './actor.js';
import { inheritedLabel, latestIncidentOfSource, noteInheritedLabel } from './inherited-label.js';
import { techniqueFilter } from '../siem/attack/read.js';
import { mapIncidentListRow, mapIncidentRow } from './mappers.js';
import { planStatusChange } from './status.js';
import { keyLocksOf, muteKeys, takeKeysBack } from '../siem/grouping/analyst-keys.js';
import { isActive, lockNames, withRetries } from '../siem/grouping/store.js';
import { fromSources } from '../siem/detection-source.js';
import {
  IncidentError,
  type IncidentBulkInput,
  type IncidentCommentInput,
  type IncidentListFilters,
  type IncidentRow,
  type IncidentSourceKind,
  type OpenOrUpdateFromSourceInput,
  type ResolveFromSourceInput,
  type SetSeverityFromSourceInput,
} from './types.js';

type Executor = Kysely<Database> | Transaction<Database>;

export interface IncidentPatch {
  status?: IncidentStatus;
  /** null unassigns. */
  assigneeId?: string | null;
  severity?: Severity;
  title?: string;
  description?: string | null;
  /** null goes back to the priority proposed from the severity. */
  priority?: IncidentPriority | null;
  tlp?: Tlp | null;
  caseReference?: string | null;
}

/** Link column of each source-driven incident source (partial unique index per column). */
const SOURCE_COLUMN = {
  alert: 'alert_rule_id',
  monitor: 'monitor_id',
  hardware: 'hardware_host_id',
} as const satisfies Record<IncidentSourceKind, keyof IncidentsTable>;

const SOURCE_EVENT_KIND = {
  external: 'external_message',
  alert: 'alert_trigger',
  monitor: 'monitor_check',
  hardware: 'hardware_check',
} as const satisfies Record<IncidentSourceKind | 'external', IncidentSourceEvent['kind']>;

const SOURCE_EVENT_SUMMARY: Record<IncidentSourceKind | 'external', string> = {
  external: 'Message from the source',
  alert: 'Alert triggered',
  monitor: 'Monitor check failed',
  hardware: 'Hardware health changed',
};

function isSourceKind(value: unknown): value is IncidentSourceKind {
  return value === 'alert' || value === 'monitor' || value === 'hardware';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const DEFAULT_LIST_LIMIT = 50;
const DEFAULT_UPDATED_SINCE_LIMIT = 100;

/** Escalate-only severity for the ON CONFLICT path (same order as `higherSeverity`). */
const ESCALATED_SEVERITY = sql<Severity>`case when array_position(array['informational','low','medium','high','critical'], excluded.severity) > array_position(array['informational','low','medium','high','critical'], incidents.severity) then excluded.severity else incidents.severity end`;

/** The priority that applies: the chosen one, else the one proposed from the severity. */
const EFFECTIVE_PRIORITY = sql<IncidentPriority>`coalesce(incidents.priority, case incidents.severity when 'critical' then 'P1' when 'high' then 'P2' when 'medium' then 'P3' else 'P4' end)`;
/** Larger is more urgent. */
const PRIORITY_RANK = sql<number>`array_position(array['P4','P3','P2','P1'], ${EFFECTIVE_PRIORITY})`;
/** Larger is stricter; no label is the least strict. */
const TLP_RANK = sql<number>`coalesce(array_position(array['CLEAR','GREEN','AMBER','AMBER+STRICT','RED'], incidents.tlp), 0)`;

const SEVERITY_RANK = sql<number>`case incidents.severity when 'critical' then 5 when 'high' then 4 when 'medium' then 3 when 'low' then 2 else 1 end`;

function isSourceEventMetadata(value: unknown): value is IncidentSourceEventMetadata {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const m = value as Record<string, unknown>;
  return (
    (isSourceKind(m.source) || m.source === 'external') &&
    typeof m.sourceId === 'string' &&
    typeof m.occurredAt === 'string' &&
    (m.data === null || m.data === undefined || (typeof m.data === 'object' && !Array.isArray(m.data)))
  );
}

/**
 * What a bulk action does to one locked row: the columns to write, `null`
 * when the row already matches the action (counts as updated, nothing
 * written), or `invalid` when the action does not apply to its status.
 */
function planBulkAction(
  row: { status: IncidentStatus; source: string; assignee_id: string | null },
  input: IncidentBulkInput,
  now: Date
): Updateable<IncidentsTable> | null | 'invalid' {
  const current = { status: row.status, source: row.source as IncidentSource };
  switch (input.action) {
    case 'acknowledge': {
      if (row.status === 'investigating') return null;
      if (row.status !== 'open') return 'invalid';
      const plan = planStatusChange(current, 'investigating', input.actorId, now);
      return plan.ok ? plan.set : 'invalid';
    }
    case 'resolve': {
      if (row.status === 'resolved') return null;
      if (row.status === 'false_positive') return 'invalid';
      const plan = planStatusChange(current, 'resolved', input.actorId, now);
      return plan.ok ? plan.set : 'invalid';
    }
    case 'assign': {
      const assigneeId = input.assigneeId ?? null;
      return row.assignee_id === assigneeId ? null : { assignee_id: assigneeId };
    }
    default:
      return 'invalid';
  }
}

export class IncidentsService {
  constructor(private db: Kysely<Database>) {}

  // ==========================================================================
  // READ SIDE
  // ==========================================================================

  /**
   * Base query for list items: incidents of one organization with the joined
   * assignee (only when still a member of the organization), project, alert
   * rule and monitor names. Every join is scoped to the incident organization.
   */
  private selectItems(executor: Executor, organizationId: string) {
    return executor
      .selectFrom('incidents')
      .leftJoin('organization_members as assignee_member', (join) =>
        join
          .onRef('assignee_member.user_id', '=', 'incidents.assignee_id')
          .onRef('assignee_member.organization_id', '=', 'incidents.organization_id')
      )
      .leftJoin('users as assignee', 'assignee.id', 'assignee_member.user_id')
      .leftJoin('projects', (join) =>
        join
          .onRef('projects.id', '=', 'incidents.project_id')
          .onRef('projects.organization_id', '=', 'incidents.organization_id')
      )
      .leftJoin('alert_rules', (join) =>
        join
          .onRef('alert_rules.id', '=', 'incidents.alert_rule_id')
          .onRef('alert_rules.organization_id', '=', 'incidents.organization_id')
      )
      .leftJoin('monitors', (join) =>
        join
          .onRef('monitors.id', '=', 'incidents.monitor_id')
          .onRef('monitors.organization_id', '=', 'incidents.organization_id')
      )
      .leftJoin('hardware_hosts', (join) =>
        join
          .onRef('hardware_hosts.id', '=', 'incidents.hardware_host_id')
          .onRef('hardware_hosts.organization_id', '=', 'incidents.organization_id')
      )
      // A receiver belongs to a project, and the project to the organization.
      .leftJoin('receivers', (join) =>
        join
          .onRef('receivers.id', '=', 'incidents.receiver_id')
          .onRef('receivers.project_id', '=', 'projects.id')
      )
      .where('incidents.organization_id', '=', organizationId)
      .selectAll('incidents')
      .select([
        'assignee.name as assignee_name',
        'assignee.email as assignee_email',
        'projects.name as project_name',
        'alert_rules.name as alert_rule_name',
        'monitors.name as monitor_name',
        'hardware_hosts.host_name as hardware_host_name',
        'receivers.name as receiver_name',
      ]);
  }

  /** Every list filter except the organization, which each query applies itself. */
  private filterCondition(filters: IncidentListFilters): Expression<SqlBool> | null {
    const eb = expressionBuilder<Database, 'incidents'>();
    const conditions: Expression<SqlBool>[] = [];

    if (filters.projectIds && filters.projectIds.length > 0) {
      conditions.push(eb('incidents.project_id', 'in', filters.projectIds));
    }
    if (filters.status && filters.status.length > 0) {
      conditions.push(eb('incidents.status', 'in', filters.status));
    }
    if (filters.source && filters.source.length > 0) {
      conditions.push(eb('incidents.source', 'in', filters.source));
    }
    if (filters.severity && filters.severity.length > 0) {
      conditions.push(eb('incidents.severity', 'in', filters.severity));
    }
    if (filters.priority && filters.priority.length > 0) {
      conditions.push(sql<SqlBool>`${EFFECTIVE_PRIORITY} = ANY(${filters.priority}::text[])`);
    }
    if (filters.tlp && filters.tlp.length > 0) {
      const labels = filters.tlp.filter((t): t is Tlp => t !== 'none');
      const anyOf: Expression<SqlBool>[] = [];
      if (labels.length > 0) anyOf.push(eb('incidents.tlp', 'in', labels));
      if (filters.tlp.includes('none')) anyOf.push(eb('incidents.tlp', 'is', null));
      conditions.push(eb.or(anyOf));
    }
    if (filters.search) {
      const term = filters.search.replace(/[\\%_]/g, (c) => '\\' + c);
      conditions.push(sql<SqlBool>`incidents.title ILIKE ${`%${term}%`} ESCAPE '\\'`);
    }
    if (filters.createdFrom) conditions.push(eb('incidents.created_at', '>=', filters.createdFrom));
    if (filters.createdTo) conditions.push(eb('incidents.created_at', '<=', filters.createdTo));
    if (filters.assigneeId === null) {
      conditions.push(eb('incidents.assignee_id', 'is', null));
    } else if (filters.assigneeId !== undefined) {
      conditions.push(eb('incidents.assignee_id', '=', filters.assigneeId));
    }
    if (filters.service) {
      conditions.push(sql<SqlBool>`${filters.service} = ANY(incidents.affected_services)`);
    }
    if (filters.technique) {
      conditions.push(sql<SqlBool>`incidents.mitre_techniques && ${techniqueFilter(filters.technique)}::text[]`);
    }
    if (filters.ruleId) {
      conditions.push(
        eb.exists(
          eb
            .selectFrom('detection_events as de')
            .select(sql.lit(1).as('one'))
            .whereRef('de.incident_id', '=', 'incidents.id')
            .whereRef('de.organization_id', '=', 'incidents.organization_id')
            .where(fromSources([filters.ruleId], 'de'))
        )
      );
      if (filters.hidden?.length) conditions.push(sql<SqlBool>`incidents.id <> ALL(${filters.hidden}::uuid[])`);
    }

    return conditions.length > 0 ? eb.and(conditions) : null;
  }

  async list(filters: IncidentListFilters): Promise<{ incidents: IncidentListItem[]; total: number }> {
    const sort = filters.sort ?? 'last_event_at';
    const order = filters.order ?? 'desc';
    const condition = this.filterCondition(filters);

    let items = this.selectItems(this.db, filters.organizationId);
    let count = this.db
      .selectFrom('incidents')
      .where('incidents.organization_id', '=', filters.organizationId);
    if (condition) {
      items = items.where(condition);
      count = count.where(condition);
    }

    if (sort === 'severity') {
      items = items.orderBy(SEVERITY_RANK, order).orderBy('incidents.last_event_at', 'desc');
    } else if (sort === 'priority') {
      items = items.orderBy(PRIORITY_RANK, order).orderBy('incidents.last_event_at', 'desc');
    } else if (sort === 'tlp') {
      items = items.orderBy(TLP_RANK, order).orderBy('incidents.last_event_at', 'desc');
    } else if (sort === 'title') {
      items = items.orderBy(sql`lower(incidents.title)`, order);
    } else if (sort === 'created_at') {
      items = items.orderBy('incidents.created_at', order);
    } else {
      items = items.orderBy('incidents.last_event_at', order);
    }
    items = items.orderBy('incidents.id', order);

    const [rows, countRow] = await Promise.all([
      items
        .limit(filters.limit ?? DEFAULT_LIST_LIMIT)
        .offset(filters.offset ?? 0)
        .execute(),
      count.select(sql<number>`count(*)::int`.as('count')).executeTakeFirstOrThrow(),
    ]);

    return { incidents: rows.map(mapIncidentListRow), total: countRow.count };
  }

  async getItem(id: string, organizationId: string): Promise<IncidentListItem | null> {
    return this.getItemWith(this.db, id, organizationId);
  }

  protected async getItemWith(
    executor: Executor,
    id: string,
    organizationId: string
  ): Promise<IncidentListItem | null> {
    const row = await this.selectItems(executor, organizationId)
      .where('incidents.id', '=', id)
      .executeTakeFirst();
    return row ? mapIncidentListRow(row) : null;
  }

  /**
   * Ids (among `incidentIds`) of incidents with at least one linked detection
   * whose project is not in `projectIds`; a detection without a project counts
   * as outside. One query for the whole batch.
   */
  async findIncidentIdsWithForeignDetections(
    organizationId: string,
    incidentIds: string[],
    projectIds: string[]
  ): Promise<Set<string>> {
    if (incidentIds.length === 0) return new Set();
    const rows = await this.db
      .selectFrom('detection_events')
      .select('incident_id')
      .distinct()
      .where('organization_id', '=', organizationId)
      .where('incident_id', 'in', incidentIds)
      .where((eb) =>
        projectIds.length > 0
          ? eb.or([eb('project_id', 'is', null), eb('project_id', 'not in', projectIds)])
          : eb.val(true)
      )
      .execute();
    return new Set(rows.map((r) => r.incident_id).filter((id): id is string => id !== null));
  }

  /** Items for the given ids in input order; unknown ids and ids of other organizations are dropped. */
  async listByIds(organizationId: string, ids: string[]): Promise<IncidentListItem[]> {
    if (ids.length === 0) return [];
    const rows = await this.selectItems(this.db, organizationId)
      .where('incidents.id', 'in', ids)
      .execute();
    const byId = new Map(rows.map((r) => [r.id, mapIncidentListRow(r)]));
    const seen = new Set<string>();
    const out: IncidentListItem[] = [];
    for (const id of ids) {
      const item = byId.get(id);
      if (item && !seen.has(id)) {
        seen.add(id);
        out.push(item);
      }
    }
    return out;
  }

  /** Incidents with `updated_at > since`, oldest change first (live stream polling). */
  async listUpdatedSince(input: {
    organizationId: string;
    since: Date;
    projectId?: string;
    sources?: IncidentSource[];
    limit?: number;
  }): Promise<IncidentListItem[]> {
    let query = this.selectItems(this.db, input.organizationId).where('incidents.updated_at', '>', input.since);
    if (input.projectId) {
      query = query.where('incidents.project_id', '=', input.projectId);
    }
    if (input.sources && input.sources.length > 0) {
      query = query.where('incidents.source', 'in', input.sources);
    }
    const rows = await query
      .orderBy('incidents.updated_at', 'asc')
      .orderBy('incidents.id', 'asc')
      .limit(input.limit ?? DEFAULT_UPDATED_SINCE_LIMIT)
      .execute();
    return rows.map(mapIncidentListRow);
  }

  private async findScoped(id: string, organizationId: string) {
    return this.db
      .selectFrom('incidents')
      .select(['id', 'source'])
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();
  }

  /** Comments oldest first, with author name and email; null when the incident is not in the organization. */
  async listComments(id: string, organizationId: string): Promise<IncidentComment[] | null> {
    if (!(await this.findScoped(id, organizationId))) return null;
    const rows = await this.db
      .selectFrom('incident_comments')
      .innerJoin('incidents', 'incidents.id', 'incident_comments.incident_id')
      // Left: the comment of a deleted account stays, without an author.
      .leftJoin('users', 'users.id', 'incident_comments.user_id')
      .select([
        'incident_comments.id',
        'incident_comments.incident_id',
        'incident_comments.user_id',
        'incident_comments.comment',
        'incident_comments.edited',
        'incident_comments.edited_at',
        'incident_comments.created_at',
        'users.name as user_name',
        'users.email as user_email',
      ])
      .where('incident_comments.incident_id', '=', id)
      .where('incidents.organization_id', '=', organizationId)
      .orderBy('incident_comments.created_at', 'asc')
      .execute();

    return rows.map((row) => ({
      id: row.id,
      incidentId: row.incident_id,
      userId: row.user_id,
      comment: row.comment,
      edited: row.edited,
      editedAt: row.edited_at,
      createdAt: row.created_at,
      userName: row.user_name,
      userEmail: row.user_email,
    }));
  }

  /** History newest first, with the acting user when there is one; null when the incident is not in the organization. */
  async listHistory(id: string, organizationId: string): Promise<IncidentHistoryEntry[] | null> {
    if (!(await this.findScoped(id, organizationId))) return null;
    const rows = await this.db
      .selectFrom('incident_history')
      .innerJoin('incidents', 'incidents.id', 'incident_history.incident_id')
      .leftJoin('users', 'users.id', 'incident_history.user_id')
      .select([
        'incident_history.id',
        'incident_history.incident_id',
        'incident_history.user_id',
        'incident_history.action',
        'incident_history.field_name',
        'incident_history.old_value',
        'incident_history.new_value',
        'incident_history.metadata',
        'incident_history.created_at',
        'users.name as user_name',
        'users.email as user_email',
      ])
      .where('incident_history.incident_id', '=', id)
      .where('incidents.organization_id', '=', organizationId)
      .orderBy('incident_history.created_at', 'desc')
      .execute();

    return rows.map((row) => ({
      id: row.id,
      incidentId: row.incident_id,
      userId: row.user_id,
      action: row.action,
      fieldName: row.field_name,
      oldValue: row.old_value,
      newValue: row.new_value,
      // A hash of whom the score is about: a name one can think of could be checked against it.
      metadata: row.metadata?.riskCrossed ? { ...row.metadata, riskCrossed: true } : row.metadata,
      createdAt: row.created_at,
      userName: row.user_name ?? undefined,
      userEmail: row.user_email ?? undefined,
    }));
  }

  /**
   * The alert triggers or monitor checks behind an alert or uptime incident,
   * newest first, read from its `created` and `source_event` history rows.
   * Empty for sigma and manual incidents; null when the incident is not in
   * the organization.
   */
  async listSourceEvents(id: string, organizationId: string): Promise<IncidentSourceEvent[] | null> {
    const incident = await this.findScoped(id, organizationId);
    if (!incident) return null;
    if (!isSourceKind(incident.source) && incident.source !== 'external') return [];

    const rows = await this.db
      .selectFrom('incident_history')
      .innerJoin('incidents', 'incidents.id', 'incident_history.incident_id')
      .select(['incident_history.id', 'incident_history.metadata', 'incident_history.created_at'])
      .where('incident_history.incident_id', '=', id)
      .where('incidents.organization_id', '=', organizationId)
      .where('incident_history.action', 'in', ['created', 'source_event'])
      .execute();

    const events: { event: IncidentSourceEvent; createdAt: number }[] = [];
    for (const row of rows) {
      const meta = row.metadata;
      if (!isSourceEventMetadata(meta)) continue;
      const data = meta.data ?? null;
      const kind = SOURCE_EVENT_KIND[meta.source];
      const summary =
        data && typeof data.summary === 'string' ? data.summary : SOURCE_EVENT_SUMMARY[meta.source];
      events.push({
        event: { id: row.id, kind, time: meta.occurredAt, summary, ...(data && { detail: data }) },
        createdAt: new Date(row.created_at).getTime(),
      });
    }

    events.sort(
      (a, b) => Date.parse(b.event.time) - Date.parse(a.event.time) || b.createdAt - a.createdAt
    );
    return events.map((e) => e.event);
  }

  // ==========================================================================
  // WRITE SIDE (user actions)
  // ==========================================================================

  /** Throws IncidentError('invalid_assignee') unless the user is a member of the organization. */
  async assertAssignableUser(organizationId: string, userId: string): Promise<void> {
    const member = UUID_RE.test(userId)
      ? await this.db
          .selectFrom('organization_members')
          .select('id')
          .where('organization_id', '=', organizationId)
          .where('user_id', '=', userId)
          .executeTakeFirst()
      : undefined;
    if (!member) {
      throw new IncidentError('invalid_assignee', 'Assignee is not a member of this organization');
    }
  }

  /**
   * Applies a user patch. History rows name `actorId` (null = no user).
   * Returns null when the incident is not in the organization. Throws
   * IncidentError `invalid_transition` for false positive on a non-security
   * incident, `invalid_assignee` for an assignee outside the organization,
   * `merged` for the status of an incident merged into another one and
   * `key_in_use` when a security incident is reopened while a newer one
   * follows the same attacker; nothing is written in these cases.
   *
   * A security incident marked as false positive silences its keys for a day,
   * unless `mute` is false (exceptions were created instead).
   */
  async update(
    id: string,
    organizationId: string,
    patch: IncidentPatch,
    actorId: string | null,
    opts: { mute?: boolean } = {}
  ): Promise<IncidentListItem | null> {
    if (patch.assigneeId) {
      await this.assertAssignableUser(organizationId, patch.assigneeId);
    }

    const activates = patch.status !== undefined && isActive(patch.status);
    const found = await withRetries(() => withIncidentActor(this.db, { userId: actorId }, async (trx) => {
      if (activates) await lockNames(trx, await keyLocksOf(trx, organizationId, [id]));
      const current = await trx
        .selectFrom('incidents')
        .select(['id', 'status', 'source', 'title', 'description', 'merged_into_incident_id', 'priority', 'tlp', 'case_reference'])
        .where('id', '=', id)
        .where('organization_id', '=', organizationId)
        .forUpdate()
        .executeTakeFirst();
      if (!current) return false;

      const set: Updateable<IncidentsTable> = {};
      if (patch.status !== undefined && patch.status !== current.status) {
        if (current.merged_into_incident_id) {
          throw new IncidentError('merged', 'This incident was merged into another one', {
            mergedIntoIncidentId: current.merged_into_incident_id,
          });
        }
        const plan = planStatusChange(
          { status: current.status, source: current.source as IncidentSource },
          patch.status,
          actorId,
          new Date()
        );
        if (!plan.ok) {
          throw new IncidentError('invalid_transition', 'False positive applies to security incidents only');
        }
        Object.assign(set, plan.set);
        if (activates && !isActive(current.status)) await takeKeysBack(trx, organizationId, id);
        if (patch.status === 'false_positive' && opts.mute !== false) await muteKeys(trx, organizationId, id);
      }
      if (patch.title !== undefined) set.title = patch.title;
      if (patch.description !== undefined) set.description = patch.description;
      if (patch.severity !== undefined) {
        set.severity = patch.severity;
        // From now on detections do not raise it. The other sources set their own.
        if (['sigma', 'manual', 'external'].includes(current.source)) set.manual_severity = patch.severity;
      }
      if (patch.assigneeId !== undefined) set.assignee_id = patch.assigneeId;
      // The history rows of these three come from the trigger (migration 108).
      if (patch.priority !== undefined && patch.priority !== current.priority) set.priority = patch.priority;
      if (patch.tlp !== undefined && patch.tlp !== current.tlp) set.tlp = patch.tlp;
      if (patch.caseReference !== undefined) {
        const reference = patch.caseReference?.trim() || null;
        if (reference !== current.case_reference) set.case_reference = reference;
      }

      if (Object.keys(set).length > 0) {
        try {
          await trx
            .updateTable('incidents')
            .set(set)
            .where('id', '=', id)
            .where('organization_id', '=', organizationId)
            .execute();
        } catch (error) {
          // Reopening an alert or monitor incident while a newer one of the same
          // rule or monitor is active hits the partial unique index.
          if ((error as { code?: string } | null)?.code === '23505') {
            throw new IncidentError(
              'invalid_transition',
              'Another incident for the same alert rule or monitor is already active'
            );
          }
          throw error;
        }
      }
      for (const field of ['title', 'description'] as const) {
        if (patch[field] === undefined || patch[field] === current[field]) continue;
        await trx
          .insertInto('incident_history')
          .values({
            incident_id: id,
            user_id: actorId,
            action: `${field}_change`,
            field_name: field,
            old_value: current[field],
            new_value: patch[field],
            metadata: null,
          })
          .execute();
      }
      return true;
    }));

    return found ? this.getItem(id, organizationId) : null;
  }

  /**
   * Acknowledges an open incident (status investigating, shown as
   * Acknowledged) on behalf of `userId`. Already acknowledged: returned
   * unchanged. Resolved or false positive: IncidentError
   * `invalid_transition`. Not in the organization: null.
   */
  async acknowledge(id: string, organizationId: string, userId: string): Promise<IncidentRow | null> {
    return withIncidentActor(this.db, { userId }, async (trx) => {
      const current = await trx
        .selectFrom('incidents')
        .selectAll()
        .where('id', '=', id)
        .where('organization_id', '=', organizationId)
        .forUpdate()
        .executeTakeFirst();
      if (!current) return null;
      if (current.status === 'investigating') return mapIncidentRow(current);
      if (current.status !== 'open') {
        throw new IncidentError('invalid_transition', 'Only open incidents can be acknowledged');
      }

      const plan = planStatusChange(
        { status: current.status, source: current.source as IncidentSource },
        'investigating',
        userId,
        new Date()
      );
      if (!plan.ok) {
        throw new IncidentError('invalid_transition', 'Only open incidents can be acknowledged');
      }
      const updated = await trx
        .updateTable('incidents')
        .set(plan.set)
        .where('id', '=', id)
        .where('organization_id', '=', organizationId)
        .returningAll()
        .executeTakeFirstOrThrow();
      return mapIncidentRow(updated);
    });
  }

  /**
   * Acknowledges, resolves or assigns several incidents on behalf of
   * `actorId` in one transaction (rows locked, every history row names the
   * actor). Duplicate ids are collapsed.
   * - acknowledge: open becomes acknowledged (stamps who and when); already
   *   acknowledged counts as updated; resolved and false positive are skipped.
   * - resolve: open or acknowledged becomes resolved (stamps who and when);
   *   already resolved counts as updated; false positive is skipped.
   * - assign: any status; `assigneeId` null unassigns. An assignee outside
   *   the organization throws IncidentError('invalid_assignee') before
   *   anything is written.
   * `updated` holds every incident whose final state matches the action, in
   * input order; `skipped` the unknown ids and ids of other organizations
   * (`not_found`) and the ids the action does not apply to
   * (`invalid_transition`); `changedIds` the rows actually modified (audit).
   */
  async bulk(input: IncidentBulkInput): Promise<IncidentBulkResult & { changedIds: string[] }> {
    if (input.action === 'reopen' || input.action === 'false_positive' || input.action === 'severity') {
      return this.bulkOneByOne(input);
    }
    if (input.action === 'assign') {
      if (input.assigneeId === undefined) {
        throw new TypeError('assigneeId is required for the assign action');
      }
      if (input.assigneeId !== null) {
        await this.assertAssignableUser(input.organizationId, input.assigneeId);
      }
    }

    const ids = [...new Set(input.ids)];
    const candidateIds = ids.filter((id) => UUID_RE.test(id));

    const outcome = await withIncidentActor(this.db, { userId: input.actorId }, async (trx) => {
      const rows =
        candidateIds.length === 0
          ? []
          : await trx
              .selectFrom('incidents')
              .select(['id', 'status', 'source', 'assignee_id'])
              .where('organization_id', '=', input.organizationId)
              .where('id', 'in', candidateIds)
              .orderBy('id')
              .forUpdate()
              .execute();
      const byId = new Map(rows.map((r) => [r.id, r]));
      const now = new Date();

      const updatedIds: string[] = [];
      const changedIds: string[] = [];
      const skipped: IncidentBulkResult['skipped'] = [];
      // Rows that need the same columns written share one UPDATE.
      const writes = new Map<string, { set: Updateable<IncidentsTable>; ids: string[] }>();

      for (const id of ids) {
        const row = byId.get(id);
        if (!row) {
          skipped.push({ id, reason: 'not_found' });
          continue;
        }
        const set = planBulkAction(row, input, now);
        if (set === 'invalid') {
          skipped.push({ id, reason: 'invalid_transition' });
          continue;
        }
        updatedIds.push(id);
        if (set === null) continue;
        changedIds.push(id);
        const key = JSON.stringify(set);
        const group = writes.get(key);
        if (group) group.ids.push(id);
        else writes.set(key, { set, ids: [id] });
      }

      for (const { set, ids: groupIds } of writes.values()) {
        await trx
          .updateTable('incidents')
          .set(set)
          .where('organization_id', '=', input.organizationId)
          .where('id', 'in', groupIds)
          .execute();
      }
      return { updatedIds, changedIds, skipped };
    });

    const updated = await this.listByIds(input.organizationId, outcome.updatedIds);
    return { updated, skipped: outcome.skipped, changedIds: outcome.changedIds };
  }

  /**
   * Reopen, false positive and severity, one incident at a time through
   * `update`: they take back or silence grouping keys, each under its own
   * locks, and one that cannot change does not hold back the others.
   * - reopen: resolved and false positive become open; an active one is left as is.
   * - false_positive: security incidents only; silences their keys like the
   *   single action without exceptions.
   * - severity: set by hand, so detections no longer raise it.
   */
  private async bulkOneByOne(input: IncidentBulkInput): Promise<IncidentBulkResult & { changedIds: string[] }> {
    if (input.action === 'severity' && !input.severity) {
      throw new TypeError('severity is required for the severity action');
    }
    const ids = [...new Set(input.ids)];
    const rows = await this.listByIds(input.organizationId, ids.filter((id) => UUID_RE.test(id)));
    const byId = new Map(rows.map((r) => [r.id, r]));

    const updatedIds: string[] = [];
    const changedIds: string[] = [];
    const skipped: IncidentBulkResult['skipped'] = [];
    for (const id of ids) {
      const incident = byId.get(id);
      if (!incident) {
        skipped.push({ id, reason: 'not_found' });
        continue;
      }
      const patch: IncidentPatch | null =
        input.action === 'reopen'
          ? isActive(incident.status)
            ? null
            : { status: 'open' }
          : input.action === 'false_positive'
            ? incident.status === 'false_positive'
              ? null
              : { status: 'false_positive' }
            : incident.severity === input.severity
              ? null
              : { severity: input.severity };
      if (!patch) {
        updatedIds.push(id);
        continue;
      }
      try {
        if (!(await this.update(id, input.organizationId, patch, input.actorId))) {
          skipped.push({ id, reason: 'not_found' });
          continue;
        }
        updatedIds.push(id);
        changedIds.push(id);
      } catch (error) {
        if (!(error instanceof IncidentError)) throw error;
        const reason = error.code === 'key_in_use' || error.code === 'merged' ? error.code : 'invalid_transition';
        skipped.push({ id, reason });
      }
    }
    const updated = await this.listByIds(input.organizationId, updatedIds);
    return { updated, skipped, changedIds };
  }

  /**
   * Adds a comment by `userId` and touches the incident's `updated_at` so
   * live detail views get an update. Returns the comment with the author
   * name and email, or null when the incident is not in the organization.
   */
  async addComment(input: IncidentCommentInput): Promise<IncidentComment | null> {
    if (!UUID_RE.test(input.incidentId)) return null;

    return this.db.transaction().execute(async (trx) => {
      const touched = await trx
        .updateTable('incidents')
        .set({ updated_at: sql`now()` })
        .where('id', '=', input.incidentId)
        .where('organization_id', '=', input.organizationId)
        .returning('id')
        .executeTakeFirst();
      if (!touched) return null;

      const row = await trx
        .insertInto('incident_comments')
        .values({ incident_id: input.incidentId, user_id: input.userId, comment: input.comment })
        .returningAll()
        .executeTakeFirstOrThrow();
      const author = await trx
        .selectFrom('users')
        .select(['name', 'email'])
        .where('id', '=', input.userId)
        .executeTakeFirst();

      return {
        id: row.id,
        incidentId: row.incident_id,
        userId: row.user_id,
        comment: row.comment,
        edited: row.edited,
        editedAt: row.edited_at,
        createdAt: row.created_at,
        userName: author?.name,
        userEmail: author?.email,
      };
    });
  }

  // ==========================================================================
  // SOURCE LIFECYCLE (alert rules, monitors)
  // ==========================================================================

  /**
   * Opens an incident for an alert rule or a monitor, or updates the active
   * one (open or acknowledged) of that source. Contract for alert evaluation
   * and monitor checks:
   * - Call it on state transitions (ok to firing, up to down) and on
   *   renotify only, not on every evaluation: each call writes one history
   *   row (`created` or `source_event`, metadata IncidentSourceEventMetadata
   *   with `data` = `metadata ?? null`, no user). An escalation also gets the
   *   trigger's `severity_change` row.
   * - Create: status open, `alert_rule_id` (source alert) or `monitor_id`
   *   (source monitor) = `sourceId`, the other one null,
   *   `last_event_at = time_window_start = time_window_end = occurredAt`.
   * - Update: `last_event_at` and `time_window_end` only move forward,
   *   severity only escalates; title, description, status and assignee stay.
   * - At most one active incident per source is a database guarantee
   *   (partial unique indexes of migration 062 + INSERT ... ON CONFLICT), so
   *   concurrent callers all get the same incident and exactly one gets
   *   `created: true`. A resolved incident is never reopened: the next call
   *   opens a new one.
   * - The source (and the project, when given) must belong to
   *   `organizationId`, otherwise IncidentError('source_not_found') is thrown
   *   and nothing is written.
   * - Never sends an "incident created" notification (the source
   *   notification already went out).
   */
  async openOrUpdateFromSource(
    input: OpenOrUpdateFromSourceInput
  ): Promise<{ incident: IncidentRow; created: boolean }> {
    const notFound = () => new IncidentError('source_not_found', 'Incident source not found');
    if (!UUID_RE.test(input.sourceId) || (input.projectId !== null && !UUID_RE.test(input.projectId))) {
      throw notFound();
    }

    return withIncidentActor(this.db, { userId: null, reason: 'source_event' }, async (trx) => {
      const owned =
        input.source === 'alert'
          ? await trx
              .selectFrom('alert_rules')
              .select('id')
              .where('id', '=', input.sourceId)
              .where('organization_id', '=', input.organizationId)
              .executeTakeFirst()
          : input.source === 'monitor'
            ? await trx
                .selectFrom('monitors')
                .select('id')
                .where('id', '=', input.sourceId)
                .where('organization_id', '=', input.organizationId)
                .executeTakeFirst()
            : await trx
                .selectFrom('hardware_hosts')
                .select('id')
                .where('id', '=', input.sourceId)
                .where('organization_id', '=', input.organizationId)
                .executeTakeFirst();
      if (!owned) throw notFound();

      if (input.projectId !== null) {
        const project = await trx
          .selectFrom('projects')
          .select('id')
          .where('id', '=', input.projectId)
          .where('organization_id', '=', input.organizationId)
          .executeTakeFirst();
        if (!project) throw notFound();
      }

      const target = SOURCE_COLUMN[input.source];
      const label = await inheritedLabel(trx, input.organizationId, [
        { from: 'previous', ids: [await latestIncidentOfSource(trx, input.organizationId, target, input.sourceId)] },
      ]);
      const row = await trx
        .insertInto('incidents')
        .values({
          organization_id: input.organizationId,
          project_id: input.projectId,
          title: input.title,
          description: input.description ?? null,
          severity: input.severity,
          status: 'open',
          source: input.source,
          alert_rule_id: input.source === 'alert' ? input.sourceId : null,
          monitor_id: input.source === 'monitor' ? input.sourceId : null,
          hardware_host_id: input.source === 'hardware' ? input.sourceId : null,
          time_window_start: input.occurredAt,
          time_window_end: input.occurredAt,
          last_event_at: input.occurredAt,
          // Only a new one: an active incident keeps the label it has.
          tlp: label?.tlp ?? null,
        })
        .onConflict((oc) =>
          oc
            // Literal predicate (no bind parameters) matching the partial
            // unique index, so Postgres can infer it as the arbiter.
            .columns(['source', target])
            .where(sql<SqlBool>`${sql.ref(target)} is not null and status in ('open', 'investigating')`)
            .doUpdateSet({
              last_event_at: sql`greatest(incidents.last_event_at, excluded.last_event_at)`,
              time_window_end: sql`greatest(coalesce(incidents.time_window_end, excluded.time_window_end), excluded.time_window_end)`,
              severity: ESCALATED_SEVERITY,
            })
            .where(sql<SqlBool>`incidents.organization_id = excluded.organization_id`)
        )
        .returningAll()
        .returning(sql<boolean>`(xmax = 0)`.as('inserted'))
        .executeTakeFirst();
      // Only reachable if the same source id were active in another
      // organization, which the ownership check above rules out.
      if (!row) throw notFound();

      const { inserted, ...incidentRow } = row;
      const metadata: IncidentSourceEventMetadata = {
        source: input.source,
        sourceId: input.sourceId,
        occurredAt: input.occurredAt.toISOString(),
        data: input.metadata ?? null,
      };
      await trx
        .insertInto('incident_history')
        .values({
          incident_id: incidentRow.id,
          user_id: null,
          action: inserted ? 'created' : 'source_event',
          field_name: null,
          old_value: null,
          new_value: null,
          metadata: { ...metadata },
        })
        .execute();
      if (inserted) await noteInheritedLabel(trx, incidentRow.id, label);

      return { incident: mapIncidentRow(incidentRow), created: inserted === true };
    });
  }

  /**
   * Resolves the active (open or acknowledged) incident of an alert rule or
   * a monitor: status resolved, `resolved_at = resolvedAt`, no resolver; the
   * history row carries `metadata.reason`. Returns null when nothing was
   * active (idempotent). Use reason `manual` when the source stops being
   * evaluated because a user disabled or deleted it (call it before the
   * delete: the incident keeps its row but loses the source id).
   */
  async resolveFromSource(input: ResolveFromSourceInput): Promise<IncidentRow | null> {
    if (!UUID_RE.test(input.sourceId)) return null;
    const column = SOURCE_COLUMN[input.source];

    return withIncidentActor(this.db, { userId: null, reason: input.reason }, async (trx) => {
      const row = await trx
        .updateTable('incidents')
        .set({ status: 'resolved', resolved_at: input.resolvedAt, resolved_by: null })
        .where('organization_id', '=', input.organizationId)
        .where('source', '=', input.source)
        .where(column, '=', input.sourceId)
        .where('status', 'in', ['open', 'investigating'])
        .returningAll()
        .executeTakeFirst();
      return row ? mapIncidentRow(row) : null;
    });
  }

  /**
   * Sets the severity (and optionally the title) of the active (open or
   * acknowledged) incident of a source, in both directions
   * (openOrUpdateFromSource only escalates and never retitles). Used when a
   * hardware host changes between warning and critical. Writes no
   * source_event row; the trigger records the `severity_change` with reason
   * `source_event` and no user. Returns null when nothing is active or
   * nothing changes.
   */
  async setSeverityFromSource(input: SetSeverityFromSourceInput): Promise<IncidentRow | null> {
    if (!UUID_RE.test(input.sourceId)) return null;
    const column = SOURCE_COLUMN[input.source];

    return withIncidentActor(this.db, { userId: null, reason: 'source_event' }, async (trx) => {
      const row = await trx
        .updateTable('incidents')
        .set({ severity: input.severity, ...(input.title !== undefined && { title: input.title }) })
        .where('organization_id', '=', input.organizationId)
        .where('source', '=', input.source)
        .where(column, '=', input.sourceId)
        .where('status', 'in', ['open', 'investigating'])
        .where((eb) =>
          input.title !== undefined
            ? eb.or([eb('severity', '!=', input.severity), eb('title', '!=', input.title)])
            : eb('severity', '!=', input.severity)
        )
        .returningAll()
        .executeTakeFirst();
      return row ? mapIncidentRow(row) : null;
    });
  }
}

export const incidentsService = new IncidentsService(db);
