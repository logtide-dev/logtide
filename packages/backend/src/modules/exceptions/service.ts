/**
 * Exception Service
 *
 * Handles CRUD operations for exceptions, stack frames, and error groups.
 */

import { markPartialDay } from '../../utils/date-range.js';
import { startOfUtcDay } from '../../utils/time-buckets.js';
import { dayIndex } from '@logtide/shared';
import { planDays } from '../../utils/day-plan.js';
import type { Expression, ExpressionBuilder, Kysely, Selectable, SqlBool } from 'kysely';
import type { StoredLogRecord } from '@logtide/reservoir';
import { sql } from 'kysely';
import type { Database } from '../../database/types.js';
import { issuesOfGroups, moveIssueToGroup } from '../integrations/issue-rows.js';
import { reservoir } from '../../database/reservoir.js';
import { ErrorGroupTriageService } from './triage-service.js';
import type {
  CreateExceptionParams,
  ErrorGroup,
  ErrorGroupFilters,
  ErrorGroupStatus,
  ErrorGroupTrendBucket,
  ExceptionWithFrames,
  ExceptionLanguage,
  ExceptionRecord,
  StackFrameRecord,
} from './types.js';

type ExceptionRow = Selectable<Database['exceptions']>;
type StackFrameRow = Selectable<Database['stack_frames']>;

export function mapExceptionRow(exception: ExceptionRow): ExceptionRecord {
  return {
    id: exception.id,
    organizationId: exception.organization_id,
    projectId: exception.project_id,
    logId: exception.log_id,
    exceptionType: exception.exception_type,
    exceptionMessage: exception.exception_message,
    language: exception.language as ExceptionLanguage,
    fingerprint: exception.fingerprint,
    rawStackTrace: exception.raw_stack_trace,
    frameCount: exception.frame_count,
    createdAt: exception.created_at,
  };
}

export function mapFrameRow(f: StackFrameRow): StackFrameRecord {
  return {
    id: f.id,
    exceptionId: f.exception_id,
    frameIndex: f.frame_index,
    filePath: f.file_path,
    functionName: f.function_name,
    lineNumber: f.line_number,
    columnNumber: f.column_number,
    isAppCode: f.is_app_code,
    codeContext: f.code_context as Record<string, unknown> | null,
    metadata: f.metadata as Record<string, unknown> | null,
    originalFile: f.original_file,
    originalLine: f.original_line,
    originalColumn: f.original_column,
    originalFunction: f.original_function,
    createdAt: f.created_at,
  };
}

/**
 * Fetch logs by id through the reservoir. getByIds is project scoped, so the
 * ids are grouped by project and fetched once per project. Rows without a
 * project are skipped (nothing to fetch). Returns a map keyed by log id.
 */
export async function fetchLogsByProject(
  rows: Array<{ log_id: string; project_id: string | null }>
): Promise<Map<string, StoredLogRecord>> {
  const idsByProject = new Map<string, string[]>();
  for (const e of rows) {
    const pid = e.project_id ?? '';
    if (!pid) continue;
    const list = idsByProject.get(pid);
    if (list) list.push(e.log_id);
    else idsByProject.set(pid, [e.log_id]);
  }

  const stored = (
    await Promise.all(
      Array.from(idsByProject.entries()).map(([pid, ids]) =>
        reservoir.getByIds({ ids, projectId: pid })
      )
    )
  ).flat() as StoredLogRecord[];

  return new Map(stored.map((l) => [l.id, l]));
}

type ErrorGroupEb = ExpressionBuilder<Database, 'error_groups'>;

/**
 * Shared select for every error group read: the group columns, the project
 * name and the names of the assignee and the resolver.
 */
function errorGroupBaseQuery(db: Kysely<Database>) {
  return db
    .selectFrom('error_groups')
    .leftJoin('projects', 'projects.id', 'error_groups.project_id')
    .leftJoin('users as assignee', 'assignee.id', 'error_groups.assigned_to')
    .leftJoin('users as resolver', 'resolver.id', 'error_groups.resolved_by')
    .select([
      'error_groups.id',
      'error_groups.organization_id',
      'error_groups.project_id',
      'projects.name as project_name',
      'error_groups.fingerprint',
      'error_groups.exception_type',
      'error_groups.exception_message',
      'error_groups.language',
      'error_groups.occurrence_count',
      'error_groups.first_seen',
      'error_groups.last_seen',
      'error_groups.status',
      'error_groups.resolved_at',
      'error_groups.resolved_by',
      'error_groups.affected_services',
      'error_groups.sample_log_id',
      'error_groups.assigned_to',
      'error_groups.regressed_at',
      'error_groups.ignored_until',
      'error_groups.ignore_until_count',
      'error_groups.ignored_event_count',
      'error_groups.created_at',
      'error_groups.updated_at',
      'assignee.name as assignee_name',
      'assignee.email as assignee_email',
      'resolver.name as resolver_name',
    ]);
}

type ErrorGroupRow = Awaited<ReturnType<ReturnType<typeof errorGroupBaseQuery>['execute']>>[number];

function mapErrorGroupRow(r: ErrorGroupRow): ErrorGroup {
  return {
    id: r.id,
    organizationId: r.organization_id,
    projectId: r.project_id,
    projectName: r.project_name,
    fingerprint: r.fingerprint,
    exceptionType: r.exception_type,
    exceptionMessage: r.exception_message,
    language: r.language as ExceptionLanguage,
    occurrenceCount: r.occurrence_count,
    firstSeen: r.first_seen,
    lastSeen: r.last_seen,
    status: r.status as ErrorGroupStatus,
    resolvedAt: r.resolved_at,
    resolvedBy: r.resolved_by,
    affectedServices: r.affected_services || [],
    sampleLogId: r.sample_log_id,
    assignedTo: r.assigned_to,
    assignedToName: r.assignee_name,
    assignedToEmail: r.assignee_email,
    regressedAt: r.regressed_at,
    ignoredUntil: r.ignored_until,
    ignoreUntilCount: r.ignore_until_count,
    ignoredEventCount: r.ignored_event_count,
    resolvedByName: r.resolver_name,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

/**
 * The where conditions shared by the data query and the count query, so the
 * two cannot drift.
 */
function buildErrorGroupConditions(eb: ErrorGroupEb, filters: ErrorGroupFilters): Expression<SqlBool>[] {
  const conds: Expression<SqlBool>[] = [
    eb('error_groups.organization_id', '=', filters.organizationId),
  ];

  if (filters.projectIds && filters.projectIds.length > 0) {
    conds.push(eb('error_groups.project_id', 'in', filters.projectIds));
  } else if (filters.projectId) {
    conds.push(eb('error_groups.project_id', '=', filters.projectId));
  }
  if (filters.status) {
    conds.push(eb('error_groups.status', '=', filters.status));
  }
  if (filters.language) {
    conds.push(eb('error_groups.language', '=', filters.language));
  }
  if (filters.search) {
    conds.push(
      eb.or([
        eb('error_groups.exception_type', 'ilike', `%${filters.search}%`),
        eb('error_groups.exception_message', 'ilike', `%${filters.search}%`),
      ])
    );
  }
  if (filters.from) {
    conds.push(eb('error_groups.last_seen', '>=', new Date(filters.from)));
  }
  if (filters.to) {
    conds.push(eb('error_groups.last_seen', '<=', new Date(filters.to)));
  }
  if (filters.assignedTo === 'unassigned') {
    conds.push(eb('error_groups.assigned_to', 'is', null));
  } else if (filters.assignedTo) {
    conds.push(eb('error_groups.assigned_to', '=', filters.assignedTo));
  }
  if (filters.service) {
    conds.push(sql<SqlBool>`${filters.service} = ANY(error_groups.affected_services)`);
  }

  return conds;
}

export class ExceptionService {
  constructor(private db: Kysely<Database>) {}

  /**
   * Create exception record with stack frames
   * The trigger will automatically update/create the error group
   */
  async createException(params: CreateExceptionParams): Promise<string> {
    const { organizationId, projectId, logId, parsedData, fingerprint, service, topFrame } = params;

    return await this.db.transaction().execute(async (trx) => {
      const exception = await trx
        .insertInto('exceptions')
        .values({
          organization_id: organizationId,
          project_id: projectId,
          log_id: logId,
          exception_type: parsedData.exceptionType,
          exception_message: parsedData.exceptionMessage,
          language: parsedData.language,
          fingerprint,
          raw_stack_trace: parsedData.rawStackTrace,
          frame_count: parsedData.frames.length,
          service: service ?? null,
          top_frame: topFrame ?? null,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      if (parsedData.frames.length > 0) {
        await trx
          .insertInto('stack_frames')
          .values(
            parsedData.frames.map((frame) => ({
              exception_id: exception.id,
              frame_index: frame.frameIndex,
              file_path: frame.filePath,
              function_name: frame.functionName || null,
              line_number: frame.lineNumber || null,
              column_number: frame.columnNumber || null,
              is_app_code: frame.isAppCode,
              code_context: frame.codeContext || null,
              metadata: frame.metadata || null,
              original_file: frame.originalFile || null,
              original_line: frame.originalLine || null,
              original_column: frame.originalColumn || null,
              original_function: frame.originalFunction || null,
            }))
          )
          .execute();
      }

      return exception.id;
    });
  }

  /**
   * Get exception with stack frames by log ID
   */
  async getExceptionByLogId(logId: string, organizationId: string): Promise<ExceptionWithFrames | null> {
    const exception = await this.db
      .selectFrom('exceptions')
      .selectAll()
      .where('log_id', '=', logId)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();

    if (!exception) return null;

    const frames = await this.db
      .selectFrom('stack_frames')
      .selectAll()
      .where('exception_id', '=', exception.id)
      .orderBy('frame_index', 'asc')
      .execute();

    const errorGroup = await this.db
      .selectFrom('error_groups')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('fingerprint', '=', exception.fingerprint)
      .where((eb) =>
        exception.project_id === null
          ? eb('project_id', 'is', null)
          : eb('project_id', '=', exception.project_id)
      )
      .executeTakeFirst();

    return {
      exception: mapExceptionRow(exception),
      frames: frames.map(mapFrameRow),
      errorGroupId: errorGroup?.id ?? null,
    };
  }

  /**
   * Get exception by ID
   */
  async getExceptionById(exceptionId: string, organizationId: string): Promise<ExceptionWithFrames | null> {
    const exception = await this.db
      .selectFrom('exceptions')
      .selectAll()
      .where('id', '=', exceptionId)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();

    if (!exception) return null;

    const frames = await this.db
      .selectFrom('stack_frames')
      .selectAll()
      .where('exception_id', '=', exception.id)
      .orderBy('frame_index', 'asc')
      .execute();

    return {
      exception: mapExceptionRow(exception),
      frames: frames.map(mapFrameRow),
    };
  }

  /**
   * Check if exception already exists for a log
   */
  async exceptionExists(logId: string): Promise<boolean> {
    const result = await this.db
      .selectFrom('exceptions')
      .select('id')
      .where('log_id', '=', logId)
      .executeTakeFirst();

    return !!result;
  }

  /**
   * Get error groups with filters
   */
  async getErrorGroups(filters: ErrorGroupFilters): Promise<{ groups: ErrorGroup[]; total: number }> {
    const sort = filters.sort ?? 'last_seen';

    let query = errorGroupBaseQuery(this.db).where((eb) =>
      eb.and(buildErrorGroupConditions(eb as unknown as ErrorGroupEb, filters))
    );

    if (sort === 'events') {
      query = query.orderBy('error_groups.occurrence_count', 'desc').orderBy('error_groups.last_seen', 'desc');
    } else if (sort === 'first_seen') {
      query = query.orderBy('error_groups.first_seen', 'desc').orderBy('error_groups.last_seen', 'desc');
    } else {
      query = query.orderBy('error_groups.last_seen', 'desc');
    }
    // Final tie-breaker so pages never repeat or skip rows sharing a timestamp
    query = query.orderBy('error_groups.id', 'asc');
    const countResult = await this.db
    // tenant-scope-ok: organization_id is applied by buildErrorGroupConditions, shared with the data query
      .selectFrom('error_groups')
      .select(sql<number>`count(*)::int`.as('count'))
      .where((eb) => eb.and(buildErrorGroupConditions(eb as unknown as ErrorGroupEb, filters)))
      .executeTakeFirst();
    const total = countResult?.count || 0;

    if (filters.limit) {
      query = query.limit(filters.limit);
    }
    if (filters.offset) {
      query = query.offset(filters.offset);
    }

    const results = await query.execute();
    const groups = results.map(mapErrorGroupRow);
    const issues = await issuesOfGroups(filters.organizationId, groups.map((g) => g.id), this.db);
    return { groups: groups.map((g) => ({ ...g, issue: issues.get(g.id) ?? null })), total };
  }

  /**
   * Get error group by ID
   */
  async getErrorGroupById(groupId: string): Promise<ErrorGroup | null> {
    const result = await errorGroupBaseQuery(this.db)
      .where('error_groups.id', '=', groupId)
      .executeTakeFirst();

    return result ? mapErrorGroupRow(result) : null;
  }

  /**
   * Update error group status. Kept for existing callers; the triage service
   * owns the rules (resolver, regression and ignore fields).
   */
  async updateErrorGroupStatus(
    groupId: string,
    organizationId: string,
    status: ErrorGroupStatus,
    resolvedBy?: string
  ): Promise<ErrorGroup | null> {
    return new ErrorGroupTriageService(this.db).updateErrorGroup(
      groupId,
      organizationId,
      { status },
      resolvedBy ?? null
    );
  }

  /**
   * Find other error groups in the same org that share this group's exception
   * type and message (the shape a fingerprint split produces). Candidates to
   * merge into this group.
   */
  async findDuplicateErrorGroups(
    groupId: string,
    organizationId: string
  ): Promise<Array<{ id: string; occurrenceCount: number; firstSeen: Date; lastSeen: Date }>> {
    const target = await this.db
      .selectFrom('error_groups')
      .select(['exception_type', 'exception_message', 'project_id'])
      .where('id', '=', groupId)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();

    if (!target) return [];

    let query = this.db
      .selectFrom('error_groups')
      .select(['id', 'occurrence_count', 'first_seen', 'last_seen'])
      .where('organization_id', '=', organizationId)
      .where('exception_type', '=', target.exception_type)
      .where('id', '!=', groupId);

    // Error groups are unique per (org, project, fingerprint), so the same
    // type+message legitimately exists in sibling projects; only surface merge
    // candidates from the target's own project.
    query =
      target.project_id === null
        ? query.where('project_id', 'is', null)
        : query.where('project_id', '=', target.project_id);

    query =
      target.exception_message === null
        ? query.where('exception_message', 'is', null)
        : query.where('exception_message', '=', target.exception_message);

    const rows = await query.execute();
    return rows.map((r) => ({
      id: r.id,
      occurrenceCount: Number(r.occurrence_count),
      firstSeen: r.first_seen as Date,
      lastSeen: r.last_seen as Date,
    }));
  }

  /**
   * Merge source error groups into a target group: reassign their exceptions to
   * the target fingerprint, fold their counts / services / first-last seen into
   * the target, then delete the now-empty source groups. All org-scoped and
   * transactional.
   */
  async mergeErrorGroups(
    targetId: string,
    sourceIds: string[],
    organizationId: string
  ): Promise<ErrorGroup | null> {
    await this.db.transaction().execute(async (trx) => {
      // Held until the end: an issue cannot be taken on a group while it is
      // being merged away. Always in id order, so two merges cannot deadlock.
      await trx
        .selectFrom('error_groups')
        .select('id')
        .where('organization_id', '=', organizationId)
        .where('id', 'in', [targetId, ...sourceIds])
        .orderBy('id')
        .forUpdate()
        .execute();

      const target = await trx
        .selectFrom('error_groups')
        .select([
          'id',
          'fingerprint',
          'project_id',
          'occurrence_count',
          'affected_services',
          'first_seen',
          'last_seen',
        ])
        .where('id', '=', targetId)
        .where('organization_id', '=', organizationId)
        .executeTakeFirst();

      if (!target) return;

      // Sources must live in the target's own project: the same fingerprint can
      // exist in sibling projects (unique per org+project+fingerprint), so an
      // org-only filter could fold in, and delete, another project's group.
      let sourcesQuery = trx
        .selectFrom('error_groups')
        .select(['id', 'fingerprint', 'occurrence_count', 'affected_services', 'first_seen', 'last_seen'])
        .where('organization_id', '=', organizationId)
        .where('id', 'in', sourceIds)
        .where('id', '!=', targetId);
      sourcesQuery =
        target.project_id === null
          ? sourcesQuery.where('project_id', 'is', null)
          : sourcesQuery.where('project_id', '=', target.project_id);
      const sources = await sourcesQuery.execute();

      if (sources.length === 0) return;

      const sourceFingerprints = sources.map((s) => s.fingerprint);

      // Point the merged-in exceptions at the target's fingerprint so trend/logs
      // queries for the target include them. Scope by project too: a sibling
      // project's exceptions can share a fingerprint string and must not be
      // retagged by this merge.
      let retag = trx
        .updateTable('exceptions')
        .set({ fingerprint: target.fingerprint })
        .where('organization_id', '=', organizationId)
        .where('fingerprint', 'in', sourceFingerprints);
      retag =
        target.project_id === null
          ? retag.where('project_id', 'is', null)
          : retag.where('project_id', '=', target.project_id);
      await retag.execute();

      const addOccurrences = sources.reduce((sum, s) => sum + Number(s.occurrence_count), 0);
      const mergedServices = Array.from(
        new Set([
          ...((target.affected_services as string[] | null) || []),
          ...sources.flatMap((s) => (s.affected_services as string[] | null) || []),
        ])
      );
      const times = [target, ...sources];
      const firstSeen = times
        .map((g) => new Date(g.first_seen as unknown as string))
        .reduce((a, b) => (a < b ? a : b));
      const lastSeen = times
        .map((g) => new Date(g.last_seen as unknown as string))
        .reduce((a, b) => (a > b ? a : b));

      await trx
        .updateTable('error_groups')
        .set({
          occurrence_count: Number(target.occurrence_count) + addOccurrences,
          affected_services: mergedServices,
          first_seen: firstSeen,
          last_seen: lastSeen,
          updated_at: new Date(),
        })
        .where('id', '=', targetId)
        .where('organization_id', '=', organizationId)
        .execute();

      // Deleting a group drops its issue: the target takes one if it has none.
      await moveIssueToGroup(trx, organizationId, sources.map((s) => s.id), targetId);

      await trx
        .deleteFrom('error_groups')
        .where('organization_id', '=', organizationId)
        .where('id', 'in', sources.map((s) => s.id))
        .execute();
    });

    return this.getErrorGroupById(targetId);
  }

  /**
   * Get error group trend (time-series data)
   */
  async getErrorGroupTrend(
    groupId: string,
    interval: '1h' | '1d' = '1d',
    days: number = 7,
    /** Daily buckets by the days of this zone; UTC days without it. */
    timeZone?: string
  ): Promise<ErrorGroupTrendBucket[]> {
    const group = await this.db
      .selectFrom('error_groups')
      .select(['fingerprint', 'organization_id', 'project_id'])
      .where('id', '=', groupId)
      .executeTakeFirst();

    if (!group) return [];

    const intervalStr = interval === '1h' ? '1 hour' : '1 day';
    const startDate = new Date();
    startDate.setDate(startDate.getDate() - days);

    // Zone days are added up from quarter hours, which every offset in use divides.
    const local = interval === '1d' ? planDays(startDate, new Date(), timeZone, 'events') : null;
    const width = local ? '15 minutes' : intervalStr;

    let query = this.db
      .selectFrom('exceptions')
      .select([
        sql<Date>`time_bucket(${width}::interval, created_at)`.as('timestamp'),
        sql<number>`count(*)::int`.as('count'),
      ])
      .where('fingerprint', '=', group.fingerprint)
      .where('organization_id', '=', group.organization_id)
      .where('created_at', '>=', startDate);

    if (group.project_id) {
      query = query.where('project_id', '=', group.project_id);
    }

    const results = await query
      .groupBy('timestamp')
      .orderBy('timestamp', 'asc')
      .execute();

    if (!local) {
      const trend = results.map((r) => ({
        timestamp: r.timestamp,
        count: r.count,
      }));
      if (interval !== '1d') return trend;
      return markPartialDay(trend, startDate, startOfUtcDay(startDate).getTime(), (p) => new Date(p.timestamp).getTime());
    }

    const counts = new Map<number, number>();
    for (const r of results) {
      const day = dayIndex(local.starts, new Date(r.timestamp).getTime());
      if (day >= 0) counts.set(day, (counts.get(day) ?? 0) + r.count);
    }
    const trend = [...counts].map(([day, count]) => ({ timestamp: new Date(local.starts[day]), count }));
    return markPartialDay(trend, startDate, local.starts[0], (p) => p.timestamp.getTime());
  }

  /**
   * Get top error groups for dashboard widget
   */
  async getTopErrorGroups(params: {
    organizationId: string;
    projectId?: string;
    limit?: number;
  }): Promise<ErrorGroup[]> {
    let query = errorGroupBaseQuery(this.db)
      .where('error_groups.organization_id', '=', params.organizationId)
      .where('error_groups.status', '=', 'open')
      .orderBy('error_groups.occurrence_count', 'desc')
      .limit(params.limit || 5);

    if (params.projectId) {
      query = query.where('error_groups.project_id', '=', params.projectId);
    }

    const results = await query.execute();
    return results.map(mapErrorGroupRow);
  }

  /**
   * Get logs for an error group (by fingerprint)
   */
  async getLogsForErrorGroup(params: {
    groupId: string;
    fingerprint: string;
    organizationId: string;
    projectId: string | null;
    firstSeen: Date;
    lastSeen: Date;
    occurrenceCount: number;
    limit?: number;
    offset?: number;
  }): Promise<{ logs: Array<{ id: string; time: Date; service: string; message: string; traceId?: string; metadata?: Record<string, unknown> }>; total: number }> {
    const limit = params.limit || 10;
    const offset = params.offset || 0;

    // Step 1: Get log_ids (with their project_id) from exceptions table (always in PG)
    let query = this.db
      .selectFrom('exceptions')
      .select(['log_id', 'project_id'])
      .where('fingerprint', '=', params.fingerprint)
      .where('organization_id', '=', params.organizationId)
      .orderBy('created_at', 'desc')
      .limit(limit)
      .offset(offset);

    if (params.projectId) {
      query = query.where('project_id', '=', params.projectId);
    }

    const exceptions = await query.execute();
    const logIds = exceptions.map(e => e.log_id);

    if (logIds.length === 0) {
      return { logs: [], total: params.occurrenceCount };
    }

    // Step 2: Fetch logs via reservoir, one call per project (getByIds is
    // project scoped and project_id is nullable per exception row).
    const logMap = await fetchLogsByProject(exceptions);

    const logs = logIds
      .map((id) => logMap.get(id))
      .filter((l): l is StoredLogRecord => Boolean(l))
      .map((l) => ({
        id: l.id,
        time: l.time,
        service: l.service,
        message: l.message,
        traceId: l.traceId,
        metadata: l.metadata,
      }));

    return {
      logs,
      total: params.occurrenceCount,
    };
  }
}
