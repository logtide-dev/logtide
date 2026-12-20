import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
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
import { logsTableDdl, spansTableDdl, spansTableUpgrades } from './daily-tables.js';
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

const LOGS: RepartitionSpec = { table: 'logs', ddl: (n) => logsTableDdl(n), key: 'id' };
const SPANS: RepartitionSpec = { table: 'spans', ddl: (n) => spansTableDdl(n), key: '(trace_id, span_id)' };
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
    command: async (query, params) => { await client.command({ query, query_params: params }); },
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
    for (const name of await tables()) await client.command({ query: `DROP TABLE IF EXISTS ${name} SYNC` });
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
  });
});
