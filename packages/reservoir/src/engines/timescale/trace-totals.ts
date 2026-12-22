// ============================================================================
// Hourly trace totals on TimescaleDB (1.9.0)
// ============================================================================
// Four objects beside the traces table (backend migration 096):
//   trace_totals          one row per project, start hour, service, root
//                         service, root operation and error; and the same for
//                         all operations together (detail false), for the
//                         reads that do not ask for one
//   trace_totals_state    one row: the hours in [floor, until) are built
//   trace_totals_changes  (project, hour) pairs whose traces changed
//   trace_totals_mark     the triggers on traces that write those pairs
//
// A summary is rewritten by every batch that carries some of its spans, and
// may move to an earlier hour. Only the database knows the hour it leaves, so
// the changes are written by triggers, in the transaction of the rows: they see
// the old and the new summary, whoever writes. An older version of LogTide, a
// cascading delete and SQL by hand leave their changes too.
//
// An hour may be read from the totals when it is built and has no change. A
// build reads the traces and removes the changes it sees in one statement, so
// with one snapshot: a summary it could not see leaves its change behind, and
// the hour keeps being read from the traces until it is built again. Summaries
// in an hour that is still too young to be built are written without a change.
//
// What could still go unseen (triggers switched off for a restore, a change
// that could not be written) is found by a check that builds a few hours again
// at every refresh, all of them about once a day, and compares.

import type { TraceQueryParams } from '../../core/types.js';
import { asQueryTimeout } from '../../core/errors.js';
import { SPAN_TOTALS_MIN_RANGE_MS } from '../../core/duration-quantum.js';

const HOUR_MS = 3_600_000;

/**
 * Summaries whose hour ended more than this ago are written with a change.
 * It must stay shorter than HOUR_SETTLE_MINUTES: an hour is built only when
 * no statement that could add summaries to it without a change still runs.
 */
const LATE_AFTER_MINUTES = 5;
/** An hour is built this long after its end. */
const HOUR_SETTLE_MINUTES = 15;
/** A changed hour is built again once nothing changed it for QUIET, or when its first change is MAX old. */
export const CHANGE_QUIET_MS = 5 * 60_000;
export const CHANGE_MAX_MS = 30 * 60_000;
/**
 * A read takes the totals only when they save it real work: from this many
 * traces in the built hours of its range on, with at least
 * TRACE_TOTALS_MIN_RATIO traces per row of operations. Below, the traces
 * answer about as fast, and with every hour from one place.
 */
export const TRACE_TOTALS_MIN_TRACES = 100_000;
export const TRACE_TOTALS_MIN_RATIO = 2;
/** How long the decision for a range holds, so that the reads of one page agree. */
const WORTH_CACHE_MS = 60_000;
/** Runs of built hours one read takes from the totals; with more, the shortest are read from the traces. */
const MAX_RUNS = 24;

/** Start of the UTC hour of a timestamptz expression, whatever the time zone of the session. */
const hourOf = (expr: string): string => `date_trunc('hour', ${expr}, 'UTC')`;

/**
 * Start of the bucket of `size` (a parameter) that `column` falls in, in
 * epoch seconds. In float8: the numeric of extract takes most of the time of a
 * volume read, and whole seconds are exact in both.
 */
export const bucketStartSql = (column: string, size: string): string =>
  `(floor(date_part('epoch', ${column}) / ${size}::float8) * ${size}::float8)::bigint`;

/** What decides whether a read can use the totals. */
export interface TraceTotalsScope {
  projects: string[];
  from: Date;
  to: Date;
}

/** Where the traces of a read come from: the totals for `runs`, the traces for `raw`. Ends are exclusive, but for a missing one. */
export interface TraceTotalsPlan {
  projects: string[];
  runs: Array<{ from: Date; to: Date }>;
  raw: Array<{ from?: Date; to?: Date }>;
}

/**
 * Splits the range of a scope into runs of complete hours and everything
 * between them, so that each instant is read from exactly one place. Null
 * without a complete hour.
 */
export function planTraceTotals(scope: TraceTotalsScope, hours: Date[]): TraceTotalsPlan | null {
  if (hours.length === 0) return null;
  let runs: Array<{ from: Date; to: Date }> = [];
  for (const hour of hours) {
    const end = new Date(hour.getTime() + HOUR_MS);
    const run = runs[runs.length - 1];
    if (run && run.to.getTime() === hour.getTime()) run.to = end;
    else runs.push({ from: hour, to: end });
  }
  if (runs.length > MAX_RUNS) {
    const length = (r: { from: Date; to: Date }) => r.to.getTime() - r.from.getTime();
    const kept = new Set([...runs].sort((a, b) => length(b) - length(a)).slice(0, MAX_RUNS));
    runs = runs.filter((r) => kept.has(r));
  }
  const raw: TraceTotalsPlan['raw'] = [];
  if (scope.from < runs[0].from) raw.push({ from: scope.from, to: runs[0].from });
  for (let i = 1; i < runs.length; i++) raw.push({ from: runs[i - 1].to, to: runs[i].from });
  raw.push({ from: runs[runs.length - 1].to });
  return { projects: scope.projects, runs, raw };
}

/** Root service of a trace summary: the root span's service, or the trace's own service while the root is unknown. */
export const TRACE_ROOT_SERVICE_SQL = "COALESCE(NULLIF(root_service_name, ''), service_name)";

// ----------------------------------------------------------------------------
// Schema (standalone installs; the backend has migration 096)
// ----------------------------------------------------------------------------

export function traceTotalsSchemaSql(s: string): string[] {
  const late = (rows: string) => `SELECT project_id, ${hourOf('start_time')} FROM ${rows} WHERE start_time < closed`;
  const mark = `INSERT INTO ${s}.trace_totals_changes (project_id, hour)`;
  const trigger = (event: 'INSERT' | 'UPDATE' | 'DELETE' | 'TRUNCATE', tables: string) => {
    const name = `trace_totals_${event.toLowerCase()}`;
    // Not CREATE OR REPLACE: it would lock out the writers at every start.
    return (
      `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid = '${s}.traces'::regclass AND tgname = '${name}') THEN` +
      ` CREATE TRIGGER ${name} AFTER ${event} ON ${s}.traces ${tables} FOR EACH STATEMENT EXECUTE FUNCTION ${s}.trace_totals_mark(); END IF; END $$`
    );
  };
  return [
    `CREATE TABLE IF NOT EXISTS ${s}.trace_totals (
      project_id TEXT NOT NULL,
      hour TIMESTAMPTZ NOT NULL,
      detail BOOLEAN NOT NULL,
      service_name TEXT NOT NULL,
      root_service_name TEXT NOT NULL,
      root_operation_name TEXT,
      error BOOLEAN NOT NULL,
      n INTEGER NOT NULL,
      spans BIGINT NOT NULL,
      ms BIGINT NOT NULL,
      max_ms INTEGER NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_trace_totals_project_hour ON ${s}.trace_totals (project_id, detail, hour)`,
    `CREATE TABLE IF NOT EXISTS ${s}.trace_totals_changes (
      project_id TEXT NOT NULL,
      hour TIMESTAMPTZ NOT NULL,
      at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
      seq BIGSERIAL NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_trace_totals_changes ON ${s}.trace_totals_changes (project_id, hour)`,
    `CREATE TABLE IF NOT EXISTS ${s}.trace_totals_state (
      only_row BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (only_row),
      floor TIMESTAMPTZ,
      until TIMESTAMPTZ,
      check_before TIMESTAMPTZ,
      checked_at TIMESTAMPTZ
    )`,
    `INSERT INTO ${s}.trace_totals_state DEFAULT VALUES ON CONFLICT DO NOTHING`,
    `CREATE OR REPLACE FUNCTION ${s}.trace_totals_mark() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE
      closed CONSTANT TIMESTAMPTZ := ${hourOf(`clock_timestamp() - INTERVAL '${LATE_AFTER_MINUTES} minutes'`)};
    BEGIN
      IF TG_OP = 'TRUNCATE' THEN
        -- No handler: a TRUNCATE that cannot forget the totals must not happen.
        UPDATE ${s}.trace_totals_state SET floor = NULL, until = NULL, check_before = NULL;
        DELETE FROM ${s}.trace_totals;
        RETURN NULL;
      END IF;
      BEGIN
        IF TG_OP = 'INSERT' THEN
          ${mark} ${late('new_rows')} GROUP BY 1, 2;
        ELSIF TG_OP = 'UPDATE' THEN
          ${mark} ${late('old_rows')} UNION ${late('new_rows')};
        ELSE
          ${mark} ${late('old_rows')} GROUP BY 1, 2;
        END IF;
      -- Only what cannot be fixed by waiting: no table, no right to it. The check
      -- finds those hours. A lock that times out fails the write instead.
      EXCEPTION WHEN undefined_table OR insufficient_privilege THEN
        RAISE WARNING 'trace totals: change not recorded: %', SQLERRM;
      END;
      RETURN NULL;
    END $$`,
    trigger('INSERT', 'REFERENCING NEW TABLE AS new_rows'),
    trigger('UPDATE', 'REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows'),
    trigger('DELETE', 'REFERENCING OLD TABLE AS old_rows'),
    trigger('TRUNCATE', ''),
  ];
}

/** The totals tables are not there (an older schema): everything works from the traces. */
export function isMissingTraceTotals(err: unknown): boolean {
  const e = err as { code?: unknown; message?: unknown } | null;
  return e?.code === '42P01' && /trace_totals/.test(String(e.message));
}

// ----------------------------------------------------------------------------
// Building
// ----------------------------------------------------------------------------

/** The columns of a totals row, in the order the statements below write and compare them. */
const COLUMNS = 'project_id, hour, service_name, root_service_name, root_operation_name, error, n, spans, ms, max_ms';

/**
 * Body of a recursive CTE `name(project_id)`: the projects of a table, found by
 * stepping through its index. A start time alone has no index, and a seek per
 * project costs less than one more index on every write.
 */
const projectsOf = (name: string, table: string): string =>
  `${name}(project_id) AS ((SELECT project_id FROM ${table} ORDER BY project_id LIMIT 1) UNION ALL` +
  ` SELECT (SELECT t.project_id FROM ${table} t WHERE t.project_id > p.project_id ORDER BY t.project_id LIMIT 1) FROM ${name} p WHERE p.project_id IS NOT NULL)`;

/** The totals rows with operations of the traces in `scope` (project_id, since, before). OFFSET 0 keeps it one index range per row of it. */
const groupedSql = (s: string, scope: string): string =>
  `SELECT x.project_id, ${hourOf('t.start_time')} AS hour, t.service_name, t.root_service_name, t.root_operation_name, t.error,` +
  ' COUNT(*)::int AS n, SUM(t.span_count)::bigint AS spans, SUM(t.duration_ms)::bigint AS ms, MAX(t.duration_ms) AS max_ms' +
  ` FROM ${scope} x CROSS JOIN LATERAL (SELECT start_time, service_name, ${TRACE_ROOT_SERVICE_SQL} AS root_service_name, root_operation_name, error, span_count, duration_ms` +
  ` FROM ${s}.traces WHERE project_id = x.project_id AND start_time >= x.since AND start_time < x.before OFFSET 0) t GROUP BY 1, 2, 3, 4, 5, 6`;

/** Writes the rows of the CTE `detail` and their sums over all operations. */
const storeSql = (s: string): string =>
  `INSERT INTO ${s}.trace_totals (detail, ${COLUMNS})` +
  ` SELECT TRUE, ${COLUMNS} FROM detail UNION ALL` +
  ' SELECT FALSE, project_id, hour, service_name, root_service_name, NULL, error, SUM(n)::int, SUM(spans)::bigint, SUM(ms)::bigint, MAX(max_ms)' +
  ' FROM detail GROUP BY project_id, hour, service_name, root_service_name, error ORDER BY 2, 1, 3';

/**
 * Builds the hours from $1 to $2 (exclusive) of every project. They were not
 * built before, so they have no totals yet.
 */
export function buildTraceHoursSql(s: string): string {
  return (
    `WITH RECURSIVE ${projectsOf('projects', `${s}.traces`)},` +
    ` seen AS (DELETE FROM ${s}.trace_totals_changes WHERE hour >= $1 AND hour < $2),` +
    ' scope AS (SELECT project_id, $1::timestamptz AS since, $2::timestamptz AS before FROM projects WHERE project_id IS NOT NULL),' +
    ` detail AS MATERIALIZED (${groupedSql(s, 'scope')}) ${storeSql(s)}`
  );
}

/**
 * Builds again at most $1 pairs of project and hour with changes inside the
 * built hours, those waiting longest first; returns how many there were as
 * `n`. A pair is due once nothing changed it for $3 ms, or its first change
 * is $4 ms old, and only for changes numbered below $2 (taken at the start of
 * the refresh; a number, since the clocks of two sessions may disagree):
 * a trickle of late traces gets its hour built every few minutes, not at every
 * call, and never twice in one. An hour of a project with no trace left is
 * due at once: a purge must not leave names behind for minutes.
 */
export function rebuildTraceHoursSql(s: string): string {
  return (
    `WITH scope AS MATERIALIZED (SELECT c.project_id, c.hour AS since, c.hour + INTERVAL '1 hour' AS before FROM ${s}.trace_totals_changes c` +
    ` WHERE c.hour >= (SELECT floor FROM ${s}.trace_totals_state) AND c.hour < (SELECT until FROM ${s}.trace_totals_state) GROUP BY c.project_id, c.hour` +
    " HAVING (MAX(c.seq) < $2::bigint AND MAX(c.at) < clock_timestamp() - $3::float8 * INTERVAL '1 millisecond')" +
    " OR (MIN(c.seq) < $2::bigint AND MIN(c.at) < clock_timestamp() - $4::float8 * INTERVAL '1 millisecond')" +
    // An hour of a project with no trace left (a purge, a project deleted): its names go now, not after the quiet period.
    ` OR (MIN(c.seq) < $2::bigint AND NOT EXISTS (SELECT 1 FROM ${s}.traces t WHERE t.project_id = c.project_id AND t.start_time >= c.hour AND t.start_time < c.hour + INTERVAL '1 hour'))` +
    ' ORDER BY MIN(c.at), c.hour DESC, c.project_id LIMIT $1),' +
    ` seen AS (DELETE FROM ${s}.trace_totals_changes c USING scope x WHERE c.project_id = x.project_id AND c.hour = x.since),` +
    ` stale AS (DELETE FROM ${s}.trace_totals t USING scope x WHERE t.project_id = x.project_id AND t.detail IN (TRUE, FALSE) AND t.hour = x.since),` +
    ` detail AS MATERIALIZED (${groupedSql(s, 'scope')}), stored AS (${storeSql(s)}) SELECT COUNT(*)::int AS n FROM scope`
  );
}

/**
 * Counts the traces from $1 to $2 (exclusive) again and writes a change for
 * every project and hour whose totals differ in anything. In one snapshot: a
 * summary written with its change in the meantime is not a difference.
 */
export function checkTraceHoursSql(s: string): string {
  const stored = `SELECT ${COLUMNS} FROM ${s}.trace_totals WHERE detail AND project_id IN (SELECT project_id FROM scope) AND hour >= $1 AND hour < $2`;
  return (
    `WITH RECURSIVE ${projectsOf('stored_projects', `${s}.trace_totals`)}, ${projectsOf('projects', `${s}.traces`)},` +
    ' scope AS MATERIALIZED (SELECT project_id, $1::timestamptz AS since, $2::timestamptz AS before' +
    ' FROM (SELECT project_id FROM projects UNION SELECT project_id FROM stored_projects) p WHERE project_id IS NOT NULL),' +
    ` fresh AS MATERIALIZED (${groupedSql(s, 'scope')}), stored AS MATERIALIZED (${stored}),` +
    ' differ AS ((SELECT * FROM fresh EXCEPT ALL SELECT * FROM stored) UNION ALL (SELECT * FROM stored EXCEPT ALL SELECT * FROM fresh))' +
    ` INSERT INTO ${s}.trace_totals_changes (project_id, hour) SELECT DISTINCT project_id, hour FROM differ d` +
    ` WHERE NOT EXISTS (SELECT 1 FROM ${s}.trace_totals_changes c WHERE c.project_id = d.project_id AND c.hour = d.hour)`
  );
}

/**
 * The end of the hours that can be built, as `closed`. A statement still
 * running may hold summaries of the hours around its start without a change,
 * so those hours wait for it; a writer whose start is not visible to this role
 * holds up everything while it runs.
 */
export function closedTraceHoursSql(s: string): string {
  return (
    `SELECT ${hourOf(
      `LEAST(clock_timestamp() - INTERVAL '${HOUR_SETTLE_MINUTES} minutes',` +
        " (SELECT MIN(COALESCE(a.xact_start, '-infinity')) FROM pg_locks l LEFT JOIN pg_stat_activity a ON a.pid = l.pid" +
        ' WHERE l.database = (SELECT oid FROM pg_database WHERE datname = current_database())' +
        ` AND l.relation = '${s}.traces'::regclass AND l.mode = 'RowExclusiveLock') - INTERVAL '${LATE_AFTER_MINUTES} minutes')`,
    )} AS closed`
  );
}

/** Start hours of the newest trace before $1 (or, for the check, of the newest totals) and of the oldest one, null without any. */
export function traceHoursAroundSql(s: string, withTotals: boolean): string {
  const edge = (projects: string, table: string, column: string) =>
    ` SELECT n.at AS newest, o.at AS oldest FROM ${projects} p` +
    ` CROSS JOIN LATERAL (SELECT MAX(${column}) AS at FROM ${table} t WHERE t.project_id = p.project_id AND ${column} < $1::timestamptz) n` +
    ` CROSS JOIN LATERAL (SELECT MIN(${column}) AS at FROM ${table} t WHERE t.project_id = p.project_id) o`;
  return (
    `WITH RECURSIVE ${projectsOf('projects', `${s}.traces`)}${withTotals ? `, ${projectsOf('stored_projects', `${s}.trace_totals`)}` : ''}` +
    ` SELECT ${hourOf('MAX(newest)')} AS newest, ${hourOf('MIN(oldest)')} AS oldest FROM (${edge('projects', `${s}.traces`, 'start_time')}` +
    `${withTotals ? ` UNION ALL${edge('stored_projects', `(SELECT * FROM ${s}.trace_totals WHERE detail)`, 'hour')}` : ''}) e`
  );
}

/**
 * Removes the totals of the projects in the hours a delete covered, after
 * their traces are gone: a purge leaves no names behind. The hours get a change
 * as well, for the traces that ended later and are still there.
 */
export function dropTraceTotalsSql(s: string): string {
  return (
    `WITH gone AS (DELETE FROM ${s}.trace_totals WHERE project_id = ANY($1) AND detail IN (TRUE, FALSE) AND hour > $2::timestamptz - INTERVAL '1 hour' AND hour <= $3` +
    ` RETURNING project_id, hour) INSERT INTO ${s}.trace_totals_changes (project_id, hour) SELECT DISTINCT project_id, hour FROM gone`
  );
}

// ----------------------------------------------------------------------------
// Reads
// ----------------------------------------------------------------------------

/** The totals scope of a trace read over a long range that asks for nothing the totals do not have, else null. */
export function traceTotalsScope(p: Omit<TraceQueryParams, 'limit'> & { bucketSeconds?: number }): TraceTotalsScope | null {
  const projects = p.projectId === undefined ? [] : Array.isArray(p.projectId) ? p.projectId : [p.projectId];
  if (projects.length === 0 || p.to.getTime() - p.from.getTime() <= SPAN_TOTALS_MIN_RANGE_MS) return null;
  if (p.organizationId?.length || p.minDurationMs !== undefined || p.maxDurationMs !== undefined) return null;
  if (p.operation !== undefined || p.spanServiceName?.length || p.attributeFilters?.length) return null;
  if (p.durationComparisons?.length || p.spanCountComparisons?.length) return null;
  if (p.bucketSeconds !== undefined && p.bucketSeconds % 3600 !== 0) return null;
  return { projects, from: p.from, to: p.to };
}

/**
 * The built part of [$2, $3) as `since` and `before`, null before anything is
 * built, in it the `changed` hours of the projects $1 in epoch milliseconds,
 * and whether the totals are `worth` reading (see TRACE_TOTALS_MIN_TRACES; $4
 * traces at least, 0 for always). The rows of operations are counted only as
 * far as the decision needs: with many operations they are about as many as
 * the traces.
 */
export function builtTraceHoursSql(s: string): string {
  const inRange = `t.project_id = ANY($1) AND t.hour >= b.since AND t.hour < b.before`;
  return (
    `WITH b AS (SELECT GREATEST(floor, $2::timestamptz) AS since, LEAST(until, $3::timestamptz) AS before FROM ${s}.trace_totals_state WHERE floor IS NOT NULL),` +
    ` traces AS (SELECT COALESCE(SUM(t.n), 0)::bigint AS n FROM ${s}.trace_totals t, b WHERE ${inRange} AND NOT t.detail)` +
    ' SELECT b.since, b.before, (SELECT array_agg(DISTINCT extract(epoch FROM c.hour)::float8 * 1000)' +
    ` FROM ${s}.trace_totals_changes c WHERE c.project_id = ANY($1) AND c.hour >= b.since AND c.hour < b.before) AS changed,` +
    ' CASE WHEN $4::bigint <= 0 THEN TRUE ELSE (SELECT x.n >= $4::bigint AND' +
    ` (SELECT COUNT(*) FROM (SELECT 1 FROM ${s}.trace_totals t, b WHERE ${inRange} AND t.detail LIMIT (SELECT n / ${TRACE_TOTALS_MIN_RATIO} + 1 FROM traces)) d)` +
    ` <= x.n / ${TRACE_TOTALS_MIN_RATIO} FROM traces x) END AS worth FROM b`
  );
}

/**
 * The traces of a plan as a relation that stands in for the traces table: the
 * filter columns, `start_time` at the start of the hour for rows of the
 * totals, and the measures `n`, `spans`, `ms` and `max_ms`. The conditions of
 * buildTraceConditions apply to it unchanged. Without `operations` the read
 * has nothing to do with operation names, and takes the rows of all together.
 */
export function traceTotalsRelation(s: string, plan: TraceTotalsPlan, bind: (value: unknown) => string, operations: boolean): string {
  const projects = bind(plan.projects);
  const columns = 'project_id, %t AS start_time, service_name, root_service_name, root_operation_name, error';
  const hours = plan.runs.map((r) => `(hour >= ${bind(r.from)} AND hour < ${bind(r.to)})`).join(' OR ');
  const totals =
    `SELECT ${columns.replace('%t', 'hour')}, n, spans, ms, max_ms FROM ${s}.trace_totals` +
    ` WHERE project_id = ANY(${projects}) AND detail = ${operations} AND (${hours})`;
  const traces = plan.raw.map(
    ({ from, to }) =>
      `SELECT ${columns.replace('%t', 'start_time')}, 1, span_count::bigint, duration_ms::bigint, duration_ms FROM ${s}.traces WHERE project_id = ANY(${projects})` +
      (from ? ` AND start_time >= ${bind(from)}` : '') +
      (to ? ` AND start_time < ${bind(to)}` : ''),
  );
  return `(${[totals, ...traces].join(' UNION ALL ')}) AS traces`;
}

// ----------------------------------------------------------------------------
// The engine's side
// ----------------------------------------------------------------------------

type Run = (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }>;

/** A refresh starts no further piece after this long. */
const BUDGET_MS = 5_000;
/** A piece faster than this is followed by one twice as large, one slower than the next by half of it. */
const FAST_PIECE_MS = 500;
const SLOW_PIECE_MS = 2_000;
const PIECE_TIMEOUT_MS = 300_000;
/** The server ends a transaction whose process stopped: its lock would hold up purges. */
const IDLE_TIMEOUT_MS = 60_000;
const MAX_PIECE_HOURS = 24;
const MAX_PIECE_PAIRS = 5_000;
/** The check covers every hour in this many refreshes, then rests until a day after it began. */
const CHECK_RUNS = 1_000;

/** Size of the next piece, by the time the last one took. */
class Pace {
  size = 1;
  constructor(private readonly max: number) {}
  took(ms: number): void {
    if (ms < FAST_PIECE_MS) this.size = Math.min(this.max, this.size * 2);
    else if (ms > SLOW_PIECE_MS) this.size = Math.max(1, Math.floor(this.size / 2));
  }
}

const dateOf = (value: unknown): Date | null => {
  // pg gives infinite timestamps as numbers.
  const ms = value === null || value === undefined ? NaN : new Date(value as string | Date).getTime();
  return Number.isFinite(ms) ? new Date(ms) : null;
};

/** Keeps the trace totals of one schema, and plans the reads that use them. */
export class TraceTotals {
  private readonly hours = new Pace(MAX_PIECE_HOURS);
  private readonly pairs = new Pace(MAX_PIECE_PAIRS);

  /** See CHANGE_QUIET_MS and CHANGE_MAX_MS (tests set them below 0). */
  quietMs = CHANGE_QUIET_MS;
  maxMs = CHANGE_MAX_MS;
  /** Tests: runs between the plan and the read. */
  afterPlan?: () => Promise<void>;
  /** Whether the totals were worth reading for a range, by projects and range to the minute. */
  private readonly worthFor = new Map<string, { worth: boolean; at: number }>();

  constructor(
    private readonly s: string,
    private readonly run: Run,
    private readonly inTransaction: <T>(work: (run: Run) => Promise<T>) => Promise<T>,
    /** See TRACE_TOTALS_MIN_TRACES; 0 reads the totals wherever they are. */
    private readonly minTraces = TRACE_TOTALS_MIN_TRACES,
  ) {}

  /**
   * Splits the range of a scope into what is read from the totals and what
   * from the traces; null when nothing is built in it, or when the totals
   * would not save work. `run` is the transaction of the read: the plan and
   * the read see the same summaries. Whether the totals are worth it is decided
   * once for the reads of a page (WORTH_CACHE_MS), so that they agree.
   */
  async plan(scope: TraceTotalsScope, run: Run = this.run): Promise<TraceTotalsPlan | null> {
    const first = new Date(Math.ceil(scope.from.getTime() / HOUR_MS) * HOUR_MS);
    // The end is inclusive: a range to 10:00 has the 9 o'clock hour whole and one instant of the next.
    const last = new Date(Math.floor(scope.to.getTime() / HOUR_MS) * HOUR_MS);
    const now = Date.now();
    const key = JSON.stringify([[...scope.projects].sort(), Math.floor(scope.from.getTime() / 60_000), Math.floor(scope.to.getTime() / 60_000)]);
    const known = this.worthFor.get(key);
    const decided = known && now - known.at < WORTH_CACHE_MS ? known.worth : undefined;
    if (decided === false) return null;
    const [row] = (await run(builtTraceHoursSql(this.s), [scope.projects, first, last, decided ? 0 : this.minTraces])).rows;
    await this.afterPlan?.();
    const [since, before] = [dateOf(row?.since), dateOf(row?.before)];
    // Nothing built yet is no decision: the first hours may be built before the next read.
    if (decided === undefined && since && before) {
      if (this.worthFor.size > 1_000) this.worthFor.clear();
      this.worthFor.set(key, { worth: Boolean(row.worth), at: now });
    }
    if (!since || !before || !(decided || row.worth)) return null;
    const changed = new Set(((row.changed as unknown[] | null) ?? []).map((ms) => Math.round(Number(ms))));
    const hours: Date[] = [];
    for (let h = since.getTime(); h < before.getTime(); h += HOUR_MS) if (!changed.has(h)) hours.push(new Date(h));
    return planTraceTotals(scope, hours);
  }

  /**
   * One transaction that holds the state row: who builds, checks or removes
   * totals does so alone, and a process that dies leaves what was there before.
   * Reads and the writers of traces never take this lock.
   */
  private locked<T>(wait: boolean, work: (run: Run, state: Record<string, unknown>) => Promise<T>): Promise<T> {
    return this.inTransaction(async (run) => {
      await run(
        "SELECT set_config('statement_timeout', $1, true), set_config('idle_in_transaction_session_timeout', $2, true), set_config('work_mem', '64MB', true)",
        [String(PIECE_TIMEOUT_MS), String(IDLE_TIMEOUT_MS)],
      );
      const { rows } = await run(`SELECT floor, until, floor = '-infinity' AS complete, check_before, checked_at FROM ${this.s}.trace_totals_state FOR UPDATE${wait ? '' : ' NOWAIT'}`);
      return work(run, rows[0] ?? {});
    });
  }

  /**
   * After the traces of [from, to] are deleted: their totals go, so that a
   * purge leaves no names behind. It does not wait for a build: rows a build
   * writes from before the delete come with hours the delete marked, which are
   * read from the traces and built again. Rows a build holds make it give up
   * after a short wait, for the same reason.
   */
  /** `from` '-infinity': every hour up to `to` (a delete with no lower bound). */
  async drop(projects: string[], from: Date | '-infinity', to: Date): Promise<void> {
    try {
      await this.inTransaction(async (run) => {
        await run("SELECT set_config('lock_timeout', '2s', true)");
        await run(dropTraceTotalsSql(this.s), [projects, from, to]);
      });
    } catch (err) {
      if (isMissingTraceTotals(err)) return;
      if ((err as { code?: unknown } | null)?.code !== '55P03') throw err;
      // Its hours have no traces left, so the next refresh builds them at once (rebuildTraceHoursSql).
      console.warn('[TimescaleEngine] trace totals of a delete are left to the next refresh: a build holds them');
    }
  }

  /**
   * Checks a few built hours, then builds bounded pieces for about BUDGET_MS:
   * the hours that ended, those that changed, and the history, newest first.
   * True when nothing is left, or when another process is at it.
   */
  async refresh(): Promise<boolean> {
    const started = Date.now();
    // The changes carry the clock of the database: the start is read there too.
    // Changes are told apart by number, not by time: the clocks of two sessions may disagree by more than a second.
    let begun: string;
    /** One piece of at most `pace.size`; false when there was nothing to do. */
    const piece = async (pace: Pace, work: (run: Run, state: Record<string, unknown>) => Promise<boolean>): Promise<boolean> => {
      const at = Date.now();
      try {
        const worked = await this.locked(false, work);
        if (worked) pace.took(Date.now() - at);
        return worked;
      } catch (err) {
        if (!asQueryTimeout(err, 0, 'timescale') || pace.size === 1) throw err;
        pace.size = 1;
        return true;
      }
    };
    try {
      begun = String((await this.run(`SELECT nextval(pg_get_serial_sequence('${this.s}.trace_totals_changes', 'seq')) AS seq`)).rows[0].seq);
      try {
        await this.locked(false, (run, state) => this.check(run, state));
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        if (code === '55P03' || code === '42P01') throw err;
        // A check that fails (an hour too big, a statement timeout) must not stop the building: its hours are skipped.
        console.warn('[TimescaleEngine] the check of the trace totals skips some hours:', err instanceof Error ? err.message : err);
        await this.locked(false, (run, state) => this.skipCheck(run, state)).catch(() => undefined);
      }
      for (;;) {
        const closed = dateOf((await this.run(closedTraceHoursSql(this.s))).rows[0]?.closed);
        const ended = closed !== null && (await piece(this.hours, (run, state) => this.buildEnded(run, state, closed)));
        const changed = await piece(this.pairs, (run) => this.buildChanged(run, begun));
        const history = await piece(this.hours, (run, state) => this.buildHistory(run, state));
        if (!ended && !changed && !history) return true;
        if (Date.now() - started > BUDGET_MS) return false;
      }
    } catch (err) {
      const code = (err as { code?: unknown } | null)?.code;
      // 55P03: another process holds the lock. 42P01: no totals in this database.
      if (code === '55P03' || code === '42P01') return true;
      throw err;
    }
  }

  /** The hours that ended since the last build; the first one only sets where the history begins. */
  private async buildEnded(run: Run, state: Record<string, unknown>, closed: Date): Promise<boolean> {
    const until = dateOf(state.until);
    if (!until) {
      await run(`UPDATE ${this.s}.trace_totals_state SET floor = $1, until = $1`, [closed]);
      return true;
    }
    if (until >= closed) return false;
    const end = new Date(Math.min(closed.getTime(), until.getTime() + this.hours.size * HOUR_MS));
    await run(buildTraceHoursSql(this.s), [until, end]);
    await run(`UPDATE ${this.s}.trace_totals_state SET until = $1`, [end]);
    return true;
  }

  private async buildChanged(run: Run, started: string): Promise<boolean> {
    return Number((await run(rebuildTraceHoursSql(this.s), [this.pairs.size, started, this.quietMs, this.maxMs])).rows[0]?.n ?? 0) > 0;
  }

  /** The newest hours with traces before the floor; with none left, everything before is known to be empty. */
  private async buildHistory(run: Run, state: Record<string, unknown>): Promise<boolean> {
    const floor = dateOf(state.floor);
    if (!floor || state.complete === true) return false;
    const newest = dateOf((await run(traceHoursAroundSql(this.s, false), [floor])).rows[0]?.newest);
    if (!newest) {
      await run(`UPDATE ${this.s}.trace_totals_state SET floor = '-infinity'`);
      return true;
    }
    const end = new Date(newest.getTime() + HOUR_MS);
    const start = new Date(end.getTime() - this.hours.size * HOUR_MS);
    await run(buildTraceHoursSql(this.s), [start, end]);
    await run(`UPDATE ${this.s}.trace_totals_state SET floor = $1`, [start]);
    return true;
  }

  /** The next few built hours before `check_before`, going back; at the end it starts over a day after the last start. */
  private async check(run: Run, state: Record<string, unknown>): Promise<void> {
    const piece = await this.nextCheck(run, state);
    if (!piece) return;
    await run(checkTraceHoursSql(this.s), [piece.start, piece.end]);
    await this.checked(run, state, piece.start);
  }

  /** Moves the check past the hours it would look at now, without looking. */
  private async skipCheck(run: Run, state: Record<string, unknown>): Promise<void> {
    const piece = await this.nextCheck(run, state);
    if (piece) await this.checked(run, state, piece.start);
  }

  private async checked(run: Run, state: Record<string, unknown>, start: Date): Promise<void> {
    await run(`UPDATE ${this.s}.trace_totals_state SET check_before = $1${dateOf(state.check_before) ? '' : ', checked_at = NOW()'}`, [start]);
  }

  /** The hours the check looks at next, null when it rests (and then notes that). */
  private async nextCheck(run: Run, state: Record<string, unknown>): Promise<{ start: Date; end: Date } | null> {
    const until = dateOf(state.until);
    if (!until) return null;
    const begun = dateOf(state.check_before);
    if (!begun && state.checked_at && Date.now() - new Date(state.checked_at as string).getTime() < 20 * HOUR_MS) return null;
    const [around] = (await run(traceHoursAroundSql(this.s, true), [begun ?? until])).rows;
    const [newest, oldest] = [dateOf(around?.newest), dateOf(around?.oldest)];
    const floor = dateOf(state.floor);
    if (!newest || !oldest || (floor && newest < floor)) {
      await run(`UPDATE ${this.s}.trace_totals_state SET check_before = NULL, checked_at = COALESCE(checked_at, NOW())`);
      return null;
    }
    const hours = Math.min(MAX_PIECE_HOURS, Math.ceil((until.getTime() - oldest.getTime()) / HOUR_MS / CHECK_RUNS));
    const end = new Date(newest.getTime() + HOUR_MS);
    const start = new Date(Math.max(floor?.getTime() ?? -Infinity, end.getTime() - Math.max(1, hours) * HOUR_MS));
    return { start, end };
  }
}
