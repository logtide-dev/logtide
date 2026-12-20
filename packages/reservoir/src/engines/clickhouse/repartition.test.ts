import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, type ClickHouseClient } from '@clickhouse/client';
import {
  ensureLayout,
  isDaily,
  lockTable,
  newTable,
  OLD_SPANS_SORTING_KEY,
  repartitionPending,
  type RepartitionRunner,
  type RepartitionSpec,
  SPANS_ROW_KEY,
  SPANS_SORTING_KEY,
} from './repartition.js';
import { KNOWN_LOGS_LAYOUT, KNOWN_SPANS_LAYOUT, logsTableDdl, spansTableDdl, spansTableUpgrades } from './daily-tables.js';
import { SPAN_TOTALS_DDL } from './span-totals.js';
import { ClickHouseEngine } from './clickhouse-engine.js';

// Pre-1.6.3 logs layout (monthly, with the full-copy projection).
const LEGACY_LOGS = `
  CREATE TABLE logs (
    id UUID DEFAULT generateUUIDv4(),
    time DateTime64(3) NOT NULL,
    project_id String NOT NULL,
    service LowCardinality(String) NOT NULL,
    level LowCardinality(String) NOT NULL,
    message String NOT NULL,
    metadata String DEFAULT '{}',
    trace_id Nullable(String) DEFAULT NULL,
    span_id Nullable(String) DEFAULT NULL,
    created_at DateTime DEFAULT now(),
    session_id Nullable(String) DEFAULT NULL,
    hostname String MATERIALIZED JSONExtractString(metadata, 'hostname'),
    PROJECTION proj_service_time (SELECT * ORDER BY project_id, service, level, time)
  )
  ENGINE = MergeTree()
  PARTITION BY toYYYYMM(time)
  ORDER BY (project_id, time)
`;

const LEGACY_SPANS = `
  CREATE TABLE spans (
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
    resource_attributes String DEFAULT '{}'
  )
  ENGINE = MergeTree()
  PARTITION BY toYYYYMM(time)
  ORDER BY (project_id, trace_id, time)
`;

const LOGS: RepartitionSpec = { table: 'logs', ddl: (n) => logsTableDdl(n), key: 'id', known: KNOWN_LOGS_LAYOUT };
const SPANS: RepartitionSpec = { table: 'spans', ddl: (n) => spansTableDdl(n), key: '(trace_id, span_id)', known: { ...KNOWN_SPANS_LAYOUT, sortingKeys: [OLD_SPANS_SORTING_KEY] } };
// The spec the engine uses: brings a stale new table up to the current columns.
const SPANS_WITH_UPGRADE: RepartitionSpec = { ...SPANS, upgrade: (n) => spansTableUpgrades(n) };
// Daily partitions, sorted by trace: spans of 1.6.3 to 1.9.1.
const byTrace = (ddl: string) => ddl.replace(`ORDER BY (${SPANS_SORTING_KEY})`, `ORDER BY (${OLD_SPANS_SORTING_KEY})`);
const SPANS_BY_HOUR: RepartitionSpec = { ...SPANS_WITH_UPGRADE, key: SPANS_ROW_KEY, oldSortingKeys: [OLD_SPANS_SORTING_KEY] };
const DATABASE = 'logtide_test_repartition';
const FAST = { heartbeatMs: 50, staleMs: 500, settleMs: 0, log: () => undefined };

describe('ClickHouse move to a new table layout (integration)', { timeout: 60_000 }, () => {
  let client: ClickHouseClient;
  let available = false;

  const run = (): RepartitionRunner => ({
    command: async (query, params, _signal, queryId) => { await client.command({ query, query_params: params, query_id: queryId }); },
    rows: async <T>(query: string, params?: Record<string, unknown>) =>
      (await (await client.query({ query, query_params: params, format: 'JSONEachRow' })).json()) as T[],
  });
  const rows = <T>(query: string) => run().rows<T>(query);
  const keyOf = async (t: string) =>
    (await rows<{ k: string }>(`SELECT partition_key AS k FROM system.tables WHERE database = currentDatabase() AND name = '${t}'`))[0]?.k ?? null;
  const tables = async () =>
    (await rows<{ name: string }>('SELECT name FROM system.tables WHERE database = currentDatabase() ORDER BY name')).map((r) => r.name);
  const logIds = async () =>
    (await rows<{ id: string }>('SELECT toString(id) AS id FROM logs ORDER BY id')).map((r) => r.id);

  let n = 0;
  const insertLog = (time: string, metadata = '{}') =>
    client.command({
      query: `INSERT INTO logs (id, time, project_id, service, level, message, metadata)
              VALUES (generateUUIDv4(), '${time}', 'p1', 'api', 'info', 'm${n++}', '${metadata}')`,
    });

  beforeAll(async () => {
    const probe = createClient({ url: 'http://localhost:18123', username: 'default', password: '' });
    try {
      await probe.command({ query: `CREATE DATABASE IF NOT EXISTS ${DATABASE}` });
      available = true;
    } catch {
      console.warn('ClickHouse not available at localhost:18123 - skipping daily partition tests');
    } finally {
      await probe.close();
    }
    if (available) client = createClient({ url: 'http://localhost:18123', username: 'default', password: '', database: DATABASE });
  });

  beforeEach(async ({ skip }) => {
    if (!available) skip();
    for (const name of await tables()) await client.command({ query: `DROP TABLE IF EXISTS \`${name}\` SYNC` });
  });

  afterAll(async () => {
    if (!available) return;
    await client.command({ query: `DROP DATABASE IF EXISTS ${DATABASE} SYNC` });
    await client.close();
  });

  async function seedLogs(): Promise<void> {
    await client.command({ query: LEGACY_LOGS });
    await insertLog('2026-09-30 23:59:59.000', '{"hostname":"a"}');
    await insertLog('2026-10-01 00:00:00.000');
    await insertLog('2026-10-01 12:00:00.000');
    await insertLog('2026-10-02 08:00:00.000');
  }

  it('leaves a daily-partitioned table alone', async () => {
    await client.command({ query: logsTableDdl('logs') });
    expect(await ensureLayout(run(), LOGS, FAST)).toBe(true);
    expect(await tables()).toEqual(['logs']);
  });

  it('moves a monthly table to daily partitions with every row, then cleans up', async () => {
    await seedLogs();
    const before = await logIds();

    expect(await ensureLayout(run(), LOGS, FAST)).toBe(true);

    expect(isDaily(await keyOf('logs'))).toBe(true);
    expect(await logIds()).toEqual(before);
    expect(await tables()).toEqual(['logs']);
    const days = await rows<{ p: string }>(
      "SELECT DISTINCT partition AS p FROM system.parts WHERE database = currentDatabase() AND table = 'logs' AND active ORDER BY p",
    );
    expect(days.map((d) => d.p)).toEqual(['20260930', '20261001', '20261002']);
    // MATERIALIZED columns are recomputed, not copied.
    const [host] = await rows<{ h: string }>("SELECT hostname AS h FROM logs WHERE time = '2026-09-30 23:59:59.000'");
    expect(host.h).toBe('a');
  });

  it('adds the rows written to the old table after their day was copied', async () => {
    await seedLogs();
    let late: string[] = [];
    await ensureLayout(run(), LOGS, {
      ...FAST,
      afterCopy: async () => {
        await insertLog('2026-10-01 13:00:00.000'); // already-copied day
        await insertLog('2026-10-05 09:00:00.000'); // day that did not exist yet
        late = await logIds();
      },
    });
    expect(await logIds()).toEqual(late);
    expect(late).toHaveLength(6);
    expect(await tables()).toEqual(['logs']);
  });

  it('resumes an interrupted move without duplicating rows, and blocks deletes meanwhile', async () => {
    await seedLogs();
    const before = await logIds();

    await expect(
      ensureLayout(run(), LOGS, { ...FAST, afterCopy: async () => { throw new Error('killed'); } }),
    ).rejects.toThrow('killed');
    expect(await repartitionPending(run(), 'logs')).toBe(true);
    expect(isDaily(await keyOf('logs'))).toBe(false);

    // A live holder is never taken over; a stale one is.
    expect(await ensureLayout(run(), LOGS, { ...FAST, staleMs: 60_000 })).toBe(false);
    await new Promise((r) => setTimeout(r, 700));
    expect(await ensureLayout(run(), LOGS, FAST)).toBe(true);

    expect(await logIds()).toEqual(before);
    expect(await repartitionPending(run(), 'logs')).toBe(false);
    expect(await tables()).toEqual(['logs']);
  });

  it('keeps the monthly table when the disk is too small for the copy', async () => {
    await seedLogs();
    const messages: string[] = [];
    expect(
      await ensureLayout(run(), LOGS, { ...FAST, freeSpaceFactor: 1e15, log: (m) => messages.push(m) }),
    ).toBe(false);
    expect(isDaily(await keyOf('logs'))).toBe(false);
    expect(await tables()).toEqual(['logs']);
    expect(messages.join(' ')).toMatch(/GiB free/);
    expect(await rows(`SELECT 1 FROM system.tables WHERE database = currentDatabase() AND name = '${lockTable('logs')}'`)).toEqual([]);
  });

  it('an engine started on a pre-1.6.3 install moves both tables in the background', async () => {
    await seedLogs();
    await client.command({ query: LEGACY_SPANS });
    const before = await logIds();

    const engine = new ClickHouseEngine(
      { host: 'localhost', port: 18123, database: DATABASE, username: 'default', password: '' },
      { insertFlushMs: 50, traceSummaryFlushMs: 0, repartitionOptions: FAST },
    );
    await engine.connect();
    try {
      await engine.initialize();
      await engine.repartitionSettled();

      expect(isDaily(await keyOf('logs'))).toBe(true);
      expect(isDaily(await keyOf('spans'))).toBe(true);
      expect(await logIds()).toEqual(before);
      const [ddl] = await rows<{ q: string }>("SELECT create_table_query AS q FROM system.tables WHERE database = currentDatabase() AND name = 'logs'");
      expect(ddl.q).toContain('proj_minute_volume');
      expect(ddl.q).not.toContain('proj_service_time');
      // Retention deletes run again once the move is over.
      await engine.deleteByTimeRange({ projectId: 'p1', from: new Date(0), to: new Date('2026-10-01T00:00:00Z') });
    } finally {
      await engine.disconnect();
    }
  });

  it('moves spans keyed by trace and span id', async () => {
    await client.command({ query: LEGACY_SPANS });
    for (const [t, s, time] of [['t1', 's1', '2026-10-01 10:00:00.000'], ['t1', 's2', '2026-10-02 10:00:00.000']]) {
      await client.command({
        query: `INSERT INTO spans (time, span_id, trace_id, project_id, service_name, operation_name, start_time, end_time, duration_ms)
                VALUES ('${time}', '${s}', '${t}', 'p1', 'api', 'op', '${time}', '${time}', 1)`,
      });
    }
    expect(await ensureLayout(run(), SPANS, FAST)).toBe(true);
    expect(isDaily(await keyOf('spans'))).toBe(true);
    expect(await rows('SELECT span_id FROM spans ORDER BY span_id')).toEqual([{ span_id: 's1' }, { span_id: 's2' }]);
  });

  it('finishes a move left by an older version whose new spans table lacks the columns of 1.9.0', async () => {
    // 1.6.3 to 1.8.x: the move was interrupted during the copy, so spans_repartition_new
    // exists with the daily layout of that time (no scope or weight columns). 1.9.0
    // then added them to the live spans table on start.
    await client.command({ query: LEGACY_SPANS });
    await client.command({
      query: `INSERT INTO spans (time, span_id, trace_id, project_id, service_name, operation_name, start_time, end_time, duration_ms)
              VALUES ('2026-10-01 09:00:00.000', 's0', 't0', 'p1', 'api', 'op', '2026-10-01 09:00:00.000', '2026-10-01 09:00:00.000', 1)`,
    });
    for (const query of spansTableUpgrades('spans')) await client.command({ query });
    const staleDdl = spansTableDdl('spans_repartition_new')
      .replace(/\s*scope_name Nullable\(String\) DEFAULT NULL,/, '')
      .replace(/\s*scope_version Nullable\(String\) DEFAULT NULL,/, '')
      .replace(/\s*sample_weight Float64 DEFAULT 1,/, '')
      .replace(`,\n      ${SPAN_TOTALS_DDL}`, '');
    expect(staleDdl).not.toMatch(/scope_|sample_weight|PROJECTION/);
    await client.command({ query: staleDdl });
    await client.command({
      query: `INSERT INTO spans (time, span_id, trace_id, project_id, service_name, operation_name, start_time, end_time, duration_ms, scope_name, scope_version, sample_weight)
              VALUES ('2026-10-01 10:00:00.000', 's1', 't1', 'p1', 'api', 'op', '2026-10-01 10:00:00.000', '2026-10-01 10:00:00.000', 1, 'io.opentelemetry.http', '1.2.0', 2.5)`,
    });

    expect(await ensureLayout(run(), SPANS_WITH_UPGRADE, FAST)).toBe(true);

    expect(isDaily(await keyOf('spans'))).toBe(true);
    expect(await repartitionPending(run(), 'spans')).toBe(false);
    expect(await tables()).toEqual(['spans']);
    expect(await rows('SELECT span_id, scope_name, scope_version, sample_weight FROM spans ORDER BY span_id')).toEqual([
      { span_id: 's0', scope_name: null, scope_version: null, sample_weight: 1 },
      { span_id: 's1', scope_name: 'io.opentelemetry.http', scope_version: '1.2.0', sample_weight: 2.5 },
    ]);
  });

  describe('spans sorted by hour (1.9.2)', { timeout: 60_000 }, () => {
    const layout = async (t = 'spans') =>
      (await rows<{ p: string; s: string }>(`SELECT partition_key AS p, sorting_key AS s FROM system.tables WHERE database = currentDatabase() AND name = '${t}'`))[0];
    const MOVED = { p: 'toYYYYMMDD(time)', s: SPANS_SORTING_KEY };
    /** Every row with every column, repeated rows included. */
    const content = async (t = 'spans') =>
      (await rows<{ r: string }>(`SELECT toString(tuple(*)) AS r FROM ${t} ORDER BY r`)).map((r) => r.r);
    const command = (query: string) => client.command({ query });
    /** `n` spans from `start`, a minute apart; a row per seed and number, the same every time. */
    const insertSpans = (seed: string, start: string, count: number, ingestedAt = 1) => command(
      `INSERT INTO spans (time, span_id, trace_id, project_id, service_name, operation_name, start_time, end_time, duration_ms, duration_us, sample_weight, scope_name, attributes, ingested_at)
       SELECT toDateTime64('${start}', 3) + number * 60 AS t, concat('${seed}-', toString(number)), concat('t-', toString(intDiv(number, 5))), 'p1', 'api', 'op', t, t + 1, 1000, 1000123,
         2.5, if(number % 2 = 0, NULL, 'lib'), concat('{"n":', toString(number), '}'), ${ingestedAt} FROM numbers(${count})`,
    );
    async function seedByTrace(): Promise<void> {
      await command(byTrace(spansTableDdl('spans')));
      expect((await layout()).s).toBe(OLD_SPANS_SORTING_KEY);
      await insertSpans('a', '2026-10-01 00:00:00', 1440);
      await insertSpans('b', '2026-10-02 00:00:00', 1440);
      await insertSpans('a', '2026-10-01 00:00:00', 100); // the same rows again
      await insertSpans('a', '2026-10-01 00:00:00', 50, 2); // the same spans, sent again
      await insertSpans('early', '1900-01-01 00:00:00', 120);
      await insertSpans('1969', '1969-12-31 22:30:00', 85);
      await insertSpans('late', '2200-01-01 00:00:00', 120);
    }

    it('moves a daily table sorted by trace with every row, index, projection and column', async () => {
      await seedByTrace();
      const before = await content();
      expect(await ensureLayout(run(), SPANS_BY_HOUR, FAST)).toBe(true);
      expect(await layout()).toEqual(MOVED);
      expect(await content()).toEqual(before);
      expect(await tables()).toEqual(['spans']);
      const [{ q }] = await rows<{ q: string }>("SELECT create_table_query AS q FROM system.tables WHERE database = currentDatabase() AND name = 'spans'");
      for (const part of ['idx_spans_trace_id', 'idx_spans_parent', 'idx_spans_attributes', 'proj_span_totals', 'duration_us', 'ingested_at']) expect(q).toContain(part);
      // The totals are written with the copy, not left to be built.
      expect(await rows(`SELECT count() AS n FROM system.parts WHERE database = currentDatabase() AND table = 'spans' AND active
        AND name NOT IN (SELECT parent_name FROM system.projection_parts WHERE database = currentDatabase() AND table = 'spans' AND active)`)).toEqual([{ n: '0' }]);
      // And only once.
      const sent: string[] = [];
      expect(await ensureLayout({ ...run(), command: async (q2) => { sent.push(q2); } }, SPANS_BY_HOUR, FAST)).toBe(true);
      expect(sent).toEqual([]);
    });

    it('finds the spans of any range, also outside 1970 to 2106', async () => {
      await seedByTrace();
      const ranges: [string, string][] = [
        ['1900-01-01 00:30:00', '1900-01-01 01:10:00'], ['1969-12-31 22:45:00', '1969-12-31 23:50:00'], ['1900-01-01 00:00:00', '2026-10-01 05:00:00'],
        ['2026-10-01 10:20:00', '2026-10-01 11:20:00'], ['2026-10-02 12:00:00', '2299-12-31 00:00:00'], ['2200-01-01 00:30:00', '2200-01-01 01:30:00'],
      ];
      const counts = async () => Promise.all(ranges.map(async ([from, to]) =>
        (await rows(`SELECT count() AS n FROM spans WHERE project_id = 'p1' AND time >= toDateTime64('${from}', 3) AND time <= toDateTime64('${to}', 3)`))[0]));
      const before = await counts();
      await ensureLayout(run(), SPANS_BY_HOUR, FAST);
      await command('OPTIMIZE TABLE spans FINAL');
      expect(await counts()).toEqual(before);
    });

    it('keeps what is written during the move, repeated rows included', async () => {
      await seedByTrace();
      const base = run();
      let copied = 0;
      let expected: string[] = [];
      const busy: RepartitionRunner = {
        ...base,
        command: async (query, params) => {
          if (query.startsWith('EXCHANGE')) {
            await insertSpans('b', '2026-10-02 00:00:00', 7, 3);
            await insertSpans('a', '2026-10-01 00:00:00', 3); // a third copy of the same rows
            await insertSpans('new', '2026-10-04 00:00:00', 5);
            expected = await content();
          }
          await base.command(query, params);
          if (query.includes('REPLACE PARTITION') && ++copied === 3) await insertSpans('a', '2026-10-01 00:00:00', 60);
        },
      };
      expect(await ensureLayout(busy, SPANS_BY_HOUR, FAST)).toBe(true);
      expect(copied).toBeGreaterThanOrEqual(3);
      expect(await content()).toEqual(expected);
      expect(expected).toHaveLength(1440 * 2 + 100 + 50 + 120 + 85 + 120 + 60 + 7 + 3 + 5);
    });

    it.each(['INSERT INTO spans_repartition_stage', 'REPLACE PARTITION', 'INSERT INTO spans_repartition_done', 'EXCHANGE', 'INSERT INTO spans (', 'DROP TABLE IF EXISTS spans_repartition_new'])(
      'resumes after a crash before or after: %s', async (statement) => {
        for (const when of ['before', 'after']) {
          for (const name of await tables()) await command(`DROP TABLE IF EXISTS ${name} SYNC`);
          await seedByTrace();
          const base = run();
          let seen = 0;
          const crashing: RepartitionRunner = {
            ...base,
            command: async (query, params) => {
              const hit = query.includes(statement) && ++seen === (statement.includes('PARTITION') || statement.includes('done') ? 2 : 1);
              if (hit && when === 'before') throw new Error('killed');
              await base.command(query, params);
              if (hit) throw new Error('killed');
            },
          };
          // One late row, so that the delta after the swap has work to do.
          await expect(ensureLayout(crashing, SPANS_BY_HOUR, { ...FAST, afterCopy: () => insertSpans('late', '2026-10-01 00:00:00', 1).then(() => undefined) })).rejects.toThrow('killed');
          expect(await repartitionPending(run(), 'spans')).toBe(true);
          await insertSpans('a', '2026-10-01 00:00:00', 10, 9);
          await new Promise((r) => setTimeout(r, 600));
          expect(await ensureLayout(run(), SPANS_BY_HOUR, FAST), when).toBe(true);
          const copies = await rows<{ s: string; n: string }>("SELECT splitByChar('-', span_id)[1] AS s, count() AS n FROM spans GROUP BY s ORDER BY s");
          const late = Number(copies.find((c) => c.s === 'late')!.n);
          expect(copies.filter((c) => c.s !== 'late'), when).toEqual([{ s: '1969', n: '85' }, { s: 'a', n: '1600' }, { s: 'b', n: '1440' }, { s: 'early', n: '120' }]);
          expect([120, 121]).toContain(late); // 120 when it stopped before afterCopy ran
          expect(await layout()).toEqual(MOVED);
          expect(await tables()).toEqual(['spans']);
        }
      }, 60_000);

    it('one of several processes that start together moves the table', async () => {
      await seedByTrace();
      const before = await content();
      const results = await Promise.all(Array.from({ length: 5 }, () => ensureLayout(run(), SPANS_BY_HOUR, { ...FAST, staleMs: 60_000 })));
      expect(results.filter(Boolean).length).toBeGreaterThanOrEqual(1);
      expect(await content()).toEqual(before);
      expect(await layout()).toEqual(MOVED);
      expect(await tables()).toEqual(['spans']);
    });

    it('a holder whose lock was taken over stops before the swap', async () => {
      await seedByTrace();
      const before = await content();
      await expect(ensureLayout(run(), SPANS_BY_HOUR, { ...FAST, heartbeatMs: 60_000, afterCopy: async () => {
        await new Promise((r) => setTimeout(r, 600));
        expect(await ensureLayout(run(), SPANS_BY_HOUR, FAST)).toBe(true);
      } })).rejects.toThrow();
      expect(await content()).toEqual(before);
      expect(await layout()).toEqual(MOVED);
      expect(await tables()).toEqual(['spans']);
    });

    it('moves a monthly table once, straight to the final layout', async () => {
      await command(LEGACY_SPANS);
      for (const query of spansTableUpgrades('spans')) await command(query);
      await insertSpans('a', '2026-09-30 12:00:00', 1440);
      const before = await content();
      let swaps = 0;
      const base = run();
      await ensureLayout({ ...base, command: (q, p) => { if (q.startsWith('EXCHANGE')) swaps++; return base.command(q, p); } }, SPANS_BY_HOUR, FAST);
      expect(swaps).toBe(1);
      expect(await layout()).toEqual(MOVED);
      expect(await content()).toEqual(before);
    });

    it('takes over a move of an older version, interrupted before or after its swap', async () => {
      for (const swapped of [false, true]) {
        for (const name of await tables()) await command(`DROP TABLE IF EXISTS ${name} SYNC`);
        await command(LEGACY_SPANS);
        for (const query of spansTableUpgrades('spans')) await command(query);
        await insertSpans('a', '2026-10-01 00:00:00', 100);
        await command(byTrace(spansTableDdl(newTable('spans'))));
        await command(`INSERT INTO ${newTable('spans')} SELECT * FROM spans WHERE ${swapped ? '1' : 'time < toDateTime64(\'2026-10-01 01:00:00\', 3)'}`);
        await command('CREATE TABLE spans_repartition_done (day UInt32) ENGINE = MergeTree ORDER BY day');
        await command('INSERT INTO spans_repartition_done VALUES (20261001)');
        await insertSpans('b', '2026-10-01 00:00:00', 20); // only in the old table
        const before = await content();
        if (swapped) await command(`EXCHANGE TABLES spans AND ${newTable('spans')}`);
        expect(await ensureLayout(run(), SPANS_BY_HOUR, FAST)).toBe(true);
        expect(await content(), `swapped: ${swapped}`).toEqual(before);
        expect(await layout()).toEqual(MOVED);
        expect(await tables()).toEqual(['spans']);
      }
    });

    it('waits for queued deletes, and starts over when rows were deleted during the copy', async () => {
      await seedByTrace();
      await command('SYSTEM STOP MERGES spans');
      await command("ALTER TABLE spans DELETE WHERE startsWith(span_id, 'b-') SETTINGS mutations_sync = 0");
      expect(await ensureLayout(run(), SPANS_BY_HOUR, { ...FAST, deleteWaitMs: 100 })).toBe(false);
      expect(await tables()).toEqual(['spans']);
      await command('SYSTEM START MERGES spans');

      expect(await ensureLayout(run(), SPANS_BY_HOUR, { ...FAST, deleteWaitMs: 20_000, afterCopy: async () => {
        await command("ALTER TABLE spans DELETE WHERE startsWith(span_id, 'early-') SETTINGS mutations_sync = 1");
      } })).toBe(false);
      expect(await tables()).toEqual(['spans']);
      const before = await content();
      expect(before.filter((r) => /'(b|early)-/.test(r))).toEqual([]);

      await new Promise((r) => setTimeout(r, 1_100));
      expect(await ensureLayout(run(), SPANS_BY_HOUR, FAST)).toBe(true);
      expect(await content()).toEqual(before);
    });

    it('leaves a table it does not know alone, or one whose columns or TTL it would lose', async () => {
      await command(spansTableDdl('spans').replace(`ORDER BY (${SPANS_SORTING_KEY})`, 'ORDER BY (project_id, service_name, time)'));
      expect(await ensureLayout(run(), SPANS_BY_HOUR, FAST)).toBe(true);
      expect((await layout()).s).toBe('project_id, service_name, time');
      await command('DROP TABLE spans SYNC');

      await command(byTrace(spansTableDdl('spans')));
      await command("ALTER TABLE spans ADD COLUMN mine String DEFAULT 'x'");
      const messages: string[] = [];
      expect(await ensureLayout(run(), SPANS_BY_HOUR, { ...FAST, log: (m) => messages.push(m) })).toBe(false);
      expect(messages.join()).toContain('mine');
      expect(await tables()).toEqual(['spans']);
      await command('ALTER TABLE spans DROP COLUMN mine');
      await command('ALTER TABLE spans MODIFY TTL toDateTime(time) + INTERVAL 100 YEAR');
      expect(await ensureLayout(run(), SPANS_BY_HOUR, FAST)).toBe(false);
      expect(await tables()).toEqual(['spans']);
    });

    it('an engine answers and refuses deletes while its spans move', async () => {
      await command(byTrace(spansTableDdl('spans')));
      const config = { host: 'localhost', port: 18123, database: DATABASE, username: 'default', password: '' };
      const reads: number[] = [];
      const refused: string[] = [];
      const range = { projectId: 'p1', from: new Date('2026-10-01T10:00:00Z'), to: new Date('2026-10-01T10:59:59Z') };
      const engine: ClickHouseEngine = new ClickHouseEngine(config, {
        insertFlushMs: 20, traceSummaryFlushMs: 0, spanTotals: false,
        repartitionOptions: { ...FAST, afterCopy: async () => {
          reads.push((await engine.querySpans(range)).total);
          for (const del of [() => engine.purgeProject('p1'), () => engine.deleteSpansByTimeRange(range)]) await del().catch((err) => refused.push(String(err)));
        } },
      });
      await insertSpans('a', '2026-10-01 00:00:00', 1440);
      await engine.connect();
      try {
        await engine.initialize();
        await engine.repartitionSettled();
        reads.push((await engine.querySpans(range)).total);
        expect(reads).toEqual([60, 60]);
        expect(refused).toHaveLength(2);
        for (const message of refused) expect(message).toContain('are paused while it moves');
        expect(await layout()).toEqual(MOVED);
        // Added by an earlier start: kept although this one runs without them.
        expect((await rows<{ q: string }>("SELECT create_table_query AS q FROM system.tables WHERE database = currentDatabase() AND name = 'spans'"))[0].q).toContain('proj_span_totals');
        expect(await engine.getSpansByTraceId('t-3', 'p1')).toHaveLength(5);
        await engine.deleteSpansByTimeRange(range);
      } finally {
        await engine.disconnect();
      }
    });

    describe('when something goes wrong', () => {
      /** Runs `hook` around the first command that matches. */
      const around = (match: RegExp, hook: { before?: () => Promise<unknown>; after?: () => Promise<unknown> }): RepartitionRunner => {
        const base = run();
        let seen = false;
        return {
          ...base,
          command: async (query, params, signal, id) => {
            const hit = !seen && match.test(query);
            if (hit) seen = true;
            if (hit) await hook.before?.();
            await base.command(query, params, signal, id);
            if (hit) await hook.after?.();
          },
        };
      };
      const lockGone = async () => !(await tables()).some((t) => t.includes('_repartition_'));
      const mutationsDone = () => expect.poll(async () => Number((await rows<{ n: string }>(
        'SELECT count() AS n FROM system.mutations WHERE database = currentDatabase() AND NOT is_done'))[0].n), { timeout: 30_000 }).toBe(0);
      /** Rows per seed. */
      const seeds = async () => Object.fromEntries((await rows<{ s: string; n: string }>(
        "SELECT splitByChar('-', span_id)[1] AS s, count() AS n FROM spans GROUP BY s ORDER BY s")).map((r) => [r.s, Number(r.n)]));
      const deleteSeed = (seed: string, sync = 1) => command(`ALTER TABLE spans DELETE WHERE startsWith(span_id, '${seed}-') SETTINGS mutations_sync = ${sync}`);
      const pause = (ms: number) => new Promise((resolve) => { setTimeout(resolve, ms); });
      const config = { host: 'localhost', port: 18123, database: DATABASE, username: 'default', password: '' };
      const startEngine = async (repartitionOptions: object) => {
        const engine = new ClickHouseEngine(config, { insertFlushMs: 20, traceSummaryFlushMs: 0, spanTotals: false, tracesByHour: false, repartitionOptions: { ...FAST, ...repartitionOptions } });
        await engine.connect();
        await engine.initialize();
        return engine;
      };
      async function seedSmall(): Promise<void> {
        await command(byTrace(spansTableDdl('spans', false, { totals: false })));
        await insertSpans('a', '2026-10-01 00:00:00', 200);
        await insertSpans('b', '2026-10-02 00:00:00', 200);
      }
      const PLAIN: RepartitionSpec = { ...SPANS_BY_HOUR, ddl: (n) => spansTableDdl(n, false, { totals: false }), upgrade: (n) => spansTableUpgrades(n, 'drop') };

      it('an engine that starts right after a mover died finishes its move', async () => {
        await seedSmall();
        const killed = around(/^EXCHANGE/, { before: () => insertSpans('late', '2026-10-01 00:00:00', 50), after: async () => { throw new Error('killed'); } });
        await expect(ensureLayout(killed, PLAIN, FAST)).rejects.toThrow('killed');
        const engine = await startEngine({ staleMs: 10_000, retryMs: 500 });
        try {
          await expect.poll(lockGone, { timeout: 40_000 }).toBe(true);
          expect(await seeds()).toEqual({ a: 200, b: 200, late: 50 });
          await engine.deleteSpansByTimeRange({ projectId: 'p1', from: new Date('2026-10-02T00:00:00Z'), to: new Date('2026-10-02T23:00:00Z') });
          await mutationsDone();
          expect(await seeds()).toEqual({ a: 200, late: 50 });
        } finally {
          await engine.disconnect();
        }
      });

      it('an engine tries again after an error, and no longer once it is closed', async () => {
        await seedSmall();
        let fail = true;
        const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
        const options = { staleMs: 300, retryMs: 400, afterCopy: async () => { if (fail) throw new Error('no such luck'); } };
        const closed = await startEngine(options);
        await closed.repartitionSettled();
        await closed.disconnect();
        fail = false;
        await pause(1_500);
        expect((await layout()).s).toBe(OLD_SPANS_SORTING_KEY);

        fail = true;
        const engine = await startEngine(options);
        try {
          await expect.poll(() => errors.mock.calls.length, { timeout: 20_000 }).toBeGreaterThanOrEqual(2);
          fail = false;
          await expect.poll(lockGone, { timeout: 40_000 }).toBe(true);
          expect(await layout()).toEqual(MOVED);
          expect(await seeds()).toEqual({ a: 200, b: 200 });
        } finally {
          await engine.disconnect();
          errors.mockRestore();
        }
      });

      it('drops tables above the size limit for drops', async () => {
        const limited = createClient({
          url: 'http://localhost:18123', username: 'default', password: '', database: DATABASE,
          clickhouse_settings: { max_table_size_to_drop: '5000', max_partition_size_to_drop: '5000' } as Record<string, string>,
        });
        try {
          const base = run();
          const small: RepartitionRunner = { ...base, command: async (query, query_params) => { await limited.command({ query, query_params }); } };
          await seedSmall();
          expect(await ensureLayout(small, PLAIN, { ...FAST, heartbeatMs: 60_000 })).toBe(true);
          expect(await seeds()).toEqual({ a: 200, b: 200 });
          expect(await tables()).toEqual(['spans']);

          // A server without the settings, where only the partitions are below the limit.
          await command('DROP TABLE spans SYNC');
          await seedSmall();
          const old: RepartitionRunner = {
            ...base,
            command: async (query, params) => {
              if (/^DROP TABLE IF EXISTS spans_repartition_new/.test(query)) {
                if (query.includes('SETTINGS')) throw new Error('Unknown setting max_table_size_to_drop');
                if ((await tables()).includes(newTable('spans')) && (await content(newTable('spans'))).length > 0) throw new Error('size (60 GB) is greater than max_[table/partition]_size_to_drop');
              }
              await base.command(query, params);
            },
          };
          expect(await ensureLayout(old, PLAIN, FAST)).toBe(true);
          expect(await tables()).toEqual(['spans']);
          expect(await seeds()).toEqual({ a: 200, b: 200 });
        } finally {
          await limited.close();
        }
      });

      it('a delete queued just after the check for deletes holds', async () => {
        await seedSmall();
        await command('SYSTEM STOP MERGES spans');
        const runner = around(/CREATE TABLE\s+spans_repartition_new/, { before: async () => { await deleteSeed('b', 0); await pause(1_200); } });
        const first = await ensureLayout(runner, PLAIN, { ...FAST, afterCopy: async () => { await command('SYSTEM START MERGES spans'); await mutationsDone(); } }).catch(() => false);
        await command('SYSTEM START MERGES spans').catch(() => undefined);
        await mutationsDone();
        if (!first) expect(await ensureLayout(run(), PLAIN, FAST)).toBe(true);
        expect(await seeds()).toEqual({ a: 200 });
        expect(await layout()).toEqual(MOVED);
      });

      it.each(['before', 'after'] as const)('a delete that lands right %s the swap holds, also where commands come in parentheses', async (when) => {
        for (const wrapped of [false, true]) {
          for (const name of await tables()) await command(`DROP TABLE IF EXISTS ${name} SYNC`);
          await seedSmall();
          const runner = around(/^EXCHANGE/, { [when]: () => deleteSeed('b') });
          const rowsOf = runner.rows;
          runner.rows = async <T>(query: string, params?: Record<string, unknown>) => {
            const result = await rowsOf<T>(query, params);
            return wrapped && query.includes('system.mutations') ? result.map((m) => ({ ...m, command: `(${(m as { command: string }).command})` })) : result;
          };
          expect(await ensureLayout(runner, PLAIN, FAST)).toBe(true);
          await mutationsDone();
          expect(await seeds(), `wrapped: ${wrapped}`).toEqual({ a: 200 });
          expect(await tables()).toEqual(['spans']);
        }
      });

      it('a day dropped by the retention during the move stays away', async () => {
        for (const [match, when] of [[/INSERT INTO spans_repartition_done.*(?:at|VALUES)/, 'after'], [/MODIFY SETTING|^EXCHANGE/, 'before'], [/^EXCHANGE/, 'after']] as const) {
          for (const name of await tables()) await command(`DROP TABLE IF EXISTS ${name} SYNC`);
          await seedSmall();
          const runner = around(match, { [when]: () => command("ALTER TABLE spans DROP PARTITION ID '20261001'") });
          expect(await ensureLayout(runner, PLAIN, FAST)).toBe(true);
          expect(await seeds(), String(match)).toEqual({ b: 200 });
        }
      });

      it('ends what a dead mover left running before it goes on, and waits where it may not', async () => {
        await seedSmall();
        const base = run();
        let dead = false;
        let leftover = 'ended';
        const dying: RepartitionRunner = {
          rows: (query, params) => (dead ? Promise.reject(new Error('dead')) : base.rows(query, params)),
          command: async (query, params, signal, id) => {
            if (dead) throw new Error('dead');
            if (query.startsWith('EXCHANGE')) await insertSpans('late', '2026-10-01 00:00:00', 20);
            if (/^INSERT INTO spans \(/.test(query) && params?.day === 20261001) {
              dead = true;
              // Goes on in the server, for more than two seconds (the limit keeps the sleep to the rows it adds).
              const slow = query.replace(/^(INSERT INTO spans \([^)]*\))([\s\S]*?)(SETTINGS)/, '$1 SELECT * FROM ($2 LIMIT 100000) WHERE sleepEachRow(0.12) = 0 $3');
              expect(slow).not.toBe(query);
              base.command(slow, params, signal, id).catch((err) => { leftover = String(err); });
              await pause(300);
              throw new Error('killed');
            }
            await base.command(query, params, signal, id);
          },
        };
        await expect(ensureLayout(dying, PLAIN, FAST)).rejects.toThrow('killed');
        await pause(300);
        const powerless: RepartitionRunner = { ...base, command: (query, params, signal, id) => (query.startsWith('KILL') ? Promise.reject(new Error('not allowed')) : base.command(query, params, signal, id)) };
        await expect(ensureLayout(powerless, PLAIN, { ...FAST, killWaitMs: 300 })).rejects.toThrow('still running');
        await pause(600);
        expect(await ensureLayout(run(), PLAIN, FAST)).toBe(true);
        await pause(3_000);
        expect(await seeds()).toEqual({ a: 200, b: 200, late: 20 });
        expect(leftover).toMatch(/ended|cancelled/i);
      });

      it('copies a day again that many rows were written to', async () => {
        await seedSmall();
        const days: string[] = [];
        const runner = around(/INSERT INTO spans_repartition_done.*day:UInt32/, { after: () => insertSpans('late', '2026-10-01 00:00:00', 100) });
        const { command: inner } = runner;
        runner.command = (query, params) => {
          const day = /REPLACE PARTITION ID '(\d+)'/.exec(query)?.[1];
          if (day) days.push(day);
          return inner(query, params);
        };
        expect(await ensureLayout(runner, PLAIN, { ...FAST, recopyRows: 50 })).toBe(true);
        expect(days).toEqual(['20261001', '20261002', '20261001']);
        expect(await seeds()).toEqual({ a: 200, b: 200, late: 100 });
      });

      it('leaves tables alone that were changed by hand', async () => {
        const ddl = byTrace(spansTableDdl('spans', false, { totals: false }));
        const changes: [string, string[]][] = [
          ['ReplacingMergeTree', [ddl.replace('ENGINE = MergeTree()', 'ENGINE = ReplacingMergeTree()')]],
          ['attributes', [ddl, 'ALTER TABLE spans MODIFY COLUMN attributes String CODEC(ZSTD(9))']],
          ['mine', [ddl, 'ALTER TABLE spans ADD INDEX mine operation_name TYPE bloom_filter GRANULARITY 1']],
          ['idx_spans_parent', [ddl.replace('INDEX idx_spans_parent parent_span_id TYPE bloom_filter(0.01)', 'INDEX idx_spans_parent parent_span_id TYPE bloom_filter(0.001)')]],
          ['merge_with_ttl_timeout', [ddl, 'ALTER TABLE spans MODIFY SETTING merge_with_ttl_timeout = 7200']],
          ['mine', [ddl, 'ALTER TABLE spans ADD PROJECTION mine (SELECT count() GROUP BY service_name)']],
          ['service_name', [ddl, 'ALTER TABLE spans MODIFY COLUMN service_name FixedString(64)']],
          ['mv', [ddl, 'CREATE MATERIALIZED VIEW mv ENGINE = MergeTree ORDER BY service_name AS SELECT service_name FROM spans']],
        ];
        for (const [name, statements] of changes) {
          for (const t of await tables()) await command(`DROP TABLE IF EXISTS \`${t}\` SYNC`);
          for (const statement of statements) await command(statement);
          const [before] = await rows("SELECT create_table_query AS q FROM system.tables WHERE database = currentDatabase() AND name = 'spans'");
          const messages: string[] = [];
          expect(await ensureLayout(run(), PLAIN, { ...FAST, log: (m) => messages.push(m) }), name).toBe(false);
          expect(messages.join()).toContain(name);
          expect(await rows("SELECT create_table_query AS q FROM system.tables WHERE database = currentDatabase() AND name = 'spans'")).toEqual([before]);
          expect((await tables()).filter((t) => t.includes('repartition'))).toEqual([]);
        }
      });

      it('notices a column added during the copy, or before it goes on', async () => {
        for (const crash of [false, true]) {
          for (const name of await tables()) await command(`DROP TABLE IF EXISTS ${name} SYNC`);
          await seedSmall();
          const first = ensureLayout(run(), PLAIN, { ...FAST, afterCopy: async () => {
            await command("ALTER TABLE spans ADD COLUMN mine String DEFAULT 'x'");
            if (crash) throw new Error('killed');
          } });
          if (crash) {
            await expect(first).rejects.toThrow('killed');
            await pause(600);
            expect(await ensureLayout(run(), PLAIN, FAST)).toBe(false);
          } else {
            expect(await first).toBe(false);
          }
          expect(await tables()).toEqual(['spans']);
          expect(await rows('SELECT DISTINCT mine FROM spans')).toEqual([{ mine: 'x' }]);
        }
      });

      it('gives up, with the lock released, when the disk fills up halfway or before it goes on', async () => {
        await seedSmall();
        const full = { on: false };
        const base = run();
        const disk = (runner: RepartitionRunner): RepartitionRunner => ({
          ...runner, rows: async <T>(query: string, params?: Record<string, unknown>) => (full.on && query.includes('system.disks') ? [{ free: 1 }] as T[] : base.rows<T>(query, params)),
        });
        const messages: string[] = [];
        const log = (m: string) => messages.push(m);
        expect(await ensureLayout(disk(around(/REPLACE PARTITION/, { after: async () => { full.on = true; } })), PLAIN, { ...FAST, log })).toBe(false);
        expect(messages.join()).toContain('GiB free');
        expect(await tables()).toEqual(['spans']);

        full.on = false;
        await expect(ensureLayout(around(/REPLACE PARTITION/, { after: async () => { throw new Error('killed'); } }), PLAIN, FAST)).rejects.toThrow('killed');
        await pause(600);
        full.on = true;
        expect(await ensureLayout(disk(run()), PLAIN, FAST)).toBe(false);
        expect(await tables()).toEqual(['spans']);
        expect(await seeds()).toEqual({ a: 200, b: 200 });
      });

      it('waits for an insert that began before the swap', async () => {
        await seedSmall();
        let slow: Promise<unknown> = Promise.resolve();
        const runner = around(/^EXCHANGE/, { before: async () => {
          slow = command(`INSERT INTO spans (time, span_id, trace_id, project_id, service_name, operation_name, start_time, end_time, duration_ms)
            SELECT toDateTime64('2026-10-01 05:00:00', 3) AS t, concat('slow-', toString(number)), 't', 'p1', 's', 'o', t, t, 1 FROM numbers(20) WHERE sleepEachRow(0.14) = 0`);
          await pause(500);
        } });
        const moved = await ensureLayout(runner, PLAIN, FAST).catch(() => false);
        await slow.catch(() => undefined);
        expect(moved).toBe(true);
        expect(await seeds()).toEqual({ a: 200, b: 200, slow: 20 });
      });

      it('adds a row that shows up in the old table at the last check', async () => {
        await seedSmall();
        const base = run();
        let late = 0;
        const runner: RepartitionRunner = { ...base, rows: async <T>(query: string, params?: Record<string, unknown>) => {
          if (query.includes('HAVING sum(n) > 0') && query.startsWith('SELECT count()') && late < 2) {
            late++;
            await command(`INSERT INTO ${newTable('spans')} (time, span_id, trace_id, project_id, service_name, operation_name, start_time, end_time, duration_ms)
              SELECT toDateTime64('2026-10-01 05:00:00', 3) AS t, 'late-${late}', 't', 'p1', 's', 'o', t, t, 1`);
          }
          return base.rows<T>(query, params);
        } };
        expect(await ensureLayout(runner, PLAIN, FAST)).toBe(true);
        expect((await seeds()).late).toBe(2);
      });

      it('killed after any statement, with inserts, repeated rows and deletes going on, it ends with the exact rows', async () => {
        const seed = async () => {
          for (const name of await tables()) await command(`DROP TABLE IF EXISTS ${name} SYNC`);
          await seedSmall();
          await insertSpans('x', '2026-10-01 00:00:00', 30);
          await insertSpans('y', '2026-10-02 00:00:00', 30);
          await insertSpans('a', '2026-10-01 00:00:00', 10); // repeated rows
        };
        const counted = run();
        let total = 0;
        await seed();
        expect(await ensureLayout({ ...counted, command: (q, p) => { if (!q.includes('_lock')) total++; return counted.command(q, p); } }, PLAIN, FAST)).toBe(true);
        expect(total).toBeGreaterThan(15);

        for (let kill = 0; kill <= total; kill++) {
          await seed();
          const base = run();
          let dead = false;
          let n = 0;
          let busy = false;
          const mortal: RepartitionRunner = {
            rows: (query, params) => (dead ? Promise.reject(new Error('dead')) : base.rows(query, params)),
            command: async (query, params) => {
              if (dead) throw new Error('dead');
              if (!query.includes('_lock') && n++ === kill) {
                // The process dies; the server still does what it was told.
                dead = true;
                await base.command(query, params);
                throw new Error('killed');
              }
              // While it runs: a client sends rows, and a process that does not know of the move deletes some.
              if (!busy && n === Math.max(1, kill - 1)) {
                busy = true;
                await insertSpans('during', '2026-10-01 00:00:00', 5);
                await insertSpans('a', '2026-10-01 00:00:00', 2);
                if (kill % 2 === 0) await deleteSeed('x', 0);
              }
              await base.command(query, params);
            },
          };
          await ensureLayout(mortal, PLAIN, FAST).catch(() => false);
          await insertSpans('after', '2026-10-02 00:00:00', 5);
          await insertSpans('b', '2026-10-02 00:00:00', 3);
          await deleteSeed('y', 0);
          // Restarted at once, so that the lock still looks held, and again until it is over.
          await expect.poll(() => ensureLayout(run(), PLAIN, FAST), { timeout: 30_000, interval: 100 }).toBe(true);
          await mutationsDone();
          const end = await seeds();
          expect(end, `kill ${kill}`).toEqual({ a: busy ? 212 : 210, after: 5, b: 203, ...(busy ? { during: 5 } : {}), ...(busy && kill % 2 === 0 ? {} : { x: 30 }) });
          expect(await layout(), `kill ${kill}`).toEqual(MOVED);
          expect(await tables(), `kill ${kill}`).toEqual(['spans']);
        }
      }, 900_000);
    });
  });
});
