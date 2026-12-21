// ClickHouse layouts of the logs and spans tables (1.6.3 and later).
//
// Partitioned by day so retention drops whole days (see repartition.ts). The
// indexes and projections are declared in the statement, so a table created
// here is complete without the ALTERs that bring pre-1.6.3 tables up to date.
// There is no full-copy projection: proj_service_time doubled every write of
// these tables and the reads that used it are served by proj_minute_volume
// (logs) or were rare (spans).

import { ATTRIBUTES_INDEX_SQL } from './attribute-index.js';
import { DAILY_PARTITION_KEY, SPANS_SORTING_KEY } from './repartition.js';
import { addSpanTotalsSql, SPAN_TOTALS_DDL, SPAN_TOTALS_PROJECTION } from './span-totals.js';

/**
 * Exact span duration in microseconds (sub-millisecond spans keep their
 * length); a row written without it, or stored before it, reads its whole
 * milliseconds. duration_ms stays the column every aggregate reads.
 */
export const SPAN_DURATION_US_SQL = 'duration_us UInt64 DEFAULT toUInt64(duration_ms) * 1000';

/**
 * When the row was stored, written by ingestSpans: the trace lookup keeps the
 * last copy of a repeated span id. Rows stored before the column read the
 * epoch, so any copy written after the upgrade wins over them.
 */
export const SPAN_INGESTED_AT_SQL = 'ingested_at DateTime64(3) DEFAULT 0';

/** What older versions created besides the layouts below (RepartitionSpec.known). */
export const KNOWN_LOGS_LAYOUT = {
  sortingKeys: ['project_id, time, id'],
  projections: ['proj_service_time'],
  indexes: ['idx_message_fulltext message tokenbf_v1(32768, 3, 0) 1'],
};
export const KNOWN_SPANS_LAYOUT = { projections: ['proj_service_time', SPAN_TOTALS_PROJECTION] };

export function logsTableDdl(name: string, ifNotExists = false): string {
  return `
    CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${name} (
      id UUID DEFAULT generateUUIDv4(),
      time DateTime64(3) NOT NULL,
      project_id String NOT NULL,
      service LowCardinality(String) NOT NULL,
      level LowCardinality(String) NOT NULL,
      message String NOT NULL,
      metadata String DEFAULT '{}',
      trace_id Nullable(String) DEFAULT NULL,
      span_id Nullable(String) DEFAULT NULL,
      session_id Nullable(String) DEFAULT NULL,
      created_at DateTime DEFAULT now(),
      hostname String MATERIALIZED JSONExtractString(metadata, 'hostname'),
      INDEX idx_message_fulltext message TYPE ngrambf_v1(3, 32768, 3, 0) GRANULARITY 1,
      INDEX idx_message_lower_ngram lowerUTF8(message) TYPE ngrambf_v1(3, 32768, 3, 0) GRANULARITY 1,
      INDEX idx_trace_id trace_id TYPE bloom_filter(0.01) GRANULARITY 1,
      INDEX idx_id id TYPE bloom_filter(0.01) GRANULARITY 1,
      INDEX idx_span_id span_id TYPE bloom_filter(0.01) GRANULARITY 1,
      INDEX idx_session_id session_id TYPE bloom_filter(0.01) GRANULARITY 1,
      PROJECTION proj_minute_volume (
        SELECT project_id, toStartOfMinute(time), level, service, count()
        GROUP BY project_id, toStartOfMinute(time), level, service
      )
    )
    ENGINE = MergeTree()
    PARTITION BY ${DAILY_PARTITION_KEY}
    ORDER BY (project_id, time)
    SETTINGS index_granularity = 8192
  `;
}

/**
 * Columns and indexes added to the spans layout after 1.6.3, as idempotent ALTERs: they
 * bring an older spans table (the live one, or the new table of a move left
 * half-done by an older version) up to spansTableDdl. `totals` adds the
 * hourly span totals, removes them (so that the tables of a move match a
 * layout without them) or leaves them as they are: the live table, from which
 * an install may have removed them by hand.
 */
export function spansTableUpgrades(name: string, totals: 'add' | 'drop' | 'keep' = 'add'): string[] {
  return [
    `ALTER TABLE ${name} ADD COLUMN IF NOT EXISTS scope_name Nullable(String) DEFAULT NULL, ADD COLUMN IF NOT EXISTS scope_version Nullable(String) DEFAULT NULL`,
    `ALTER TABLE ${name} ADD COLUMN IF NOT EXISTS sample_weight Float64 DEFAULT 1`,
    // 1.9.2, metadata only: rows stored before read duration_us from their
    // whole milliseconds and ingested_at as the epoch.
    `ALTER TABLE ${name} ADD COLUMN IF NOT EXISTS ${SPAN_DURATION_US_SQL}, ADD COLUMN IF NOT EXISTS ${SPAN_INGESTED_AT_SQL}`,
    // Only declares it: parts written or merged from now on get the index, the
    // others are read without. Building it for them would queue a mutation over
    // the whole table, with the retention deletes waiting behind it.
    `ALTER TABLE ${name} ADD INDEX IF NOT EXISTS ${ATTRIBUTES_INDEX_SQL}`,
    ...(totals === 'add' ? [addSpanTotalsSql(name)] : totals === 'drop' ? [`ALTER TABLE ${name} DROP PROJECTION IF EXISTS ${SPAN_TOTALS_PROJECTION}`] : []),
  ];
}

/**
 * `totals` false leaves out the hourly span totals (SPAN_TOTALS=false).
 * `hashNames` lets ClickHouse shorten file names above 127 bytes: those of the
 * totals reach 191, and some file systems (eCryptfs) take 143; only a server
 * older than the setting goes without.
 */
export function spansTableDdl(name: string, ifNotExists = false, { totals = true, hashNames = true } = {}): string {
  return `
    CREATE TABLE ${ifNotExists ? 'IF NOT EXISTS ' : ''}${name} (
      time DateTime64(3) NOT NULL,
      span_id String NOT NULL,
      trace_id String NOT NULL,
      parent_span_id Nullable(String) DEFAULT NULL,
      organization_id Nullable(String) DEFAULT NULL,
      project_id String NOT NULL,
      service_name LowCardinality(String) NOT NULL,
      operation_name String NOT NULL,
      start_time DateTime64(3) NOT NULL,
      end_time DateTime64(3) NOT NULL,
      duration_ms UInt32 NOT NULL,
      kind LowCardinality(Nullable(String)) DEFAULT NULL,
      status_code LowCardinality(Nullable(String)) DEFAULT NULL,
      status_message Nullable(String) DEFAULT NULL,
      attributes String DEFAULT '{}',
      events String DEFAULT '[]',
      links String DEFAULT '[]',
      resource_attributes String DEFAULT '{}',
      scope_name Nullable(String) DEFAULT NULL,
      scope_version Nullable(String) DEFAULT NULL,
      sample_weight Float64 DEFAULT 1,
      ${SPAN_DURATION_US_SQL},
      ${SPAN_INGESTED_AT_SQL},
      INDEX idx_spans_trace_id trace_id TYPE bloom_filter(0.01) GRANULARITY 1,
      INDEX idx_spans_parent parent_span_id TYPE bloom_filter(0.01) GRANULARITY 1,
      INDEX ${ATTRIBUTES_INDEX_SQL}${totals ? `,
      ${SPAN_TOTALS_DDL}` : ''}
    )
    ENGINE = MergeTree()
    PARTITION BY ${DAILY_PARTITION_KEY}
    ORDER BY (${SPANS_SORTING_KEY})
    SETTINGS index_granularity = 8192${hashNames ? ', replace_long_file_name_to_hash = 1' : ''}
  `;
}
