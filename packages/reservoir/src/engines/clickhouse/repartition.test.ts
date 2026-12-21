import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createClient, type ClickHouseClient } from '@clickhouse/client';
import {
  ensureLayout,
  isDaily,
  lockTable,
  newTable,
  OLD_SPANS_SORTING_KEY,
  moveStarted,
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
const DATABASE = process.env.RESERVOIR_CH_MOVE_DATABASE ?? 'logtide_test_repartition';
/** The tests that stop a move at every statement take many minutes: every fifth one unless RESERVOIR_MOVE_EVERY_STATEMENT=1. */
const STATEMENT_STEP = process.env.RESERVOIR_MOVE_EVERY_STATEMENT === '1' ? 1 : 5;
const FAST = { heartbeatMs: 50, staleMs: 500, settleMs: 0, log: () => undefined };
/** Tables of a move, by whatever version. */
const ofMove = (name: string) => /_repartition_|_move_/.test(name);

it('no query of spans asks for time != x, which the sorting key answers wrongly on ClickHouse 24.1', () => {
  for (const file of ['apm-queries.ts', 'conversation-queries.ts', 'span-totals.ts', 'trace-totals.ts', 'clickhouse-engine.ts']) {
    const code = readFileSync(new URL(file, import.meta.url), 'utf8').replace(/^\s*(\/\/|\*).*$/gm, '');
    expect(code.match(/\btime\s*(!=|<>|NOT IN\b)|NOT\s*\(\s*time\b/g), file).toBeNull();
  }
});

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

  it('resumes an interrupted move without duplicating rows', async () => {
    await seedLogs();
    const before = await logIds();

    await expect(
      ensureLayout(run(), LOGS, { ...FAST, afterCopy: async () => { throw new Error('killed'); } }),
    ).rejects.toThrow('killed');
    expect(await moveStarted(run(), 'logs')).toBe(true);
    expect(isDaily(await keyOf('logs'))).toBe(false);

    // A live holder is never taken over; a stale one is.
    await client.command({ query: 'CREATE TABLE logs_move_lock (owner String, beat_at DateTime64(3)) ENGINE = MergeTree ORDER BY beat_at' });
    await client.command({ query: "INSERT INTO logs_move_lock SELECT 'other', now64(3)" });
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
    expect(messages.join(' ')).toMatch(/GiB/);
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
          if (/(REPLACE|ATTACH) PARTITION/.test(query) && ++copied === 3) await insertSpans('a', '2026-10-01 00:00:00', 60);
        },
      };
      expect(await ensureLayout(busy, SPANS_BY_HOUR, FAST)).toBe(true);
      expect(copied).toBeGreaterThanOrEqual(3);
      expect(await content()).toEqual(expected);
      expect(expected).toHaveLength(1440 * 2 + 100 + 50 + 120 + 85 + 120 + 60 + 7 + 3 + 5);
    });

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

    it('begins after queued deletes, and copies a day again that rows were deleted from', async () => {
      await seedByTrace();
      await command('SYSTEM STOP MERGES spans');
      await command("ALTER TABLE spans DELETE WHERE startsWith(span_id, 'b-') SETTINGS mutations_sync = 0");
      expect(await ensureLayout(run(), SPANS_BY_HOUR, FAST)).toBe(false);
      expect(await tables()).toEqual(['spans']);
      await command('SYSTEM START MERGES spans');
      await expect.poll(async () => (await content()).some((r) => r.includes("'b-"))).toBe(false);

      let before: string[] = [];
      expect(await ensureLayout(run(), SPANS_BY_HOUR, { ...FAST, afterCopy: async () => {
        await command("ALTER TABLE spans DELETE WHERE startsWith(span_id, 'early-') SETTINGS mutations_sync = 1");
        await command("ALTER TABLE spans UPDATE attributes = 'redacted' WHERE startsWith(span_id, '1969-') SETTINGS mutations_sync = 1");
        before = await content();
      } })).toBe(true);
      expect(before.filter((r) => /'(b|early)-/.test(r))).toEqual([]);
      expect(before.filter((r) => r.includes("'redacted'"))).toHaveLength(85);
      expect(await content()).toEqual(before);
      expect(await tables()).toEqual(['spans']);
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

    it('an engine answers and deletes while its spans move, and refuses deletes only around the swap', async () => {
      await command(byTrace(spansTableDdl('spans')));
      const config = { host: 'localhost', port: 18123, database: DATABASE, username: 'default', password: '' };
      const reads: number[] = [];
      const range = { projectId: 'p1', from: new Date('2026-10-01T10:00:00Z'), to: new Date('2026-10-01T10:59:59Z') };
      const other = { projectId: 'p1', from: new Date('2026-10-01T00:00:00Z'), to: new Date('2026-10-01T00:59:59Z') };
      const engine: ClickHouseEngine = new ClickHouseEngine(config, {
        insertFlushMs: 20, traceSummaryFlushMs: 0, spanTotals: false,
        repartitionOptions: { ...FAST, retryMs: 200, afterCopy: async () => {
          reads.push((await engine.querySpans(range)).total);
          await engine.deleteSpansByTimeRange(other);
        } },
      });
      await insertSpans('a', '2026-10-01 00:00:00', 1440);
      await engine.connect();
      try {
        await engine.initialize();
        await expect.poll(async () => (await layout()).s, { timeout: 40_000 }).toBe(SPANS_SORTING_KEY);
        await expect.poll(async () => (await tables()).some((t) => /^spans_(move|repartition)/.test(t)), { timeout: 20_000 }).toBe(false);
        reads.push((await engine.querySpans(range)).total);
        expect(new Set(reads)).toEqual(new Set([60]));
        expect((await engine.querySpans(other)).total).toBe(0);
        // Added by an earlier start: kept although this one runs without them.
        expect((await rows<{ q: string }>("SELECT create_table_query AS q FROM system.tables WHERE database = currentDatabase() AND name = 'spans'"))[0].q).toContain('proj_span_totals');
        expect(await engine.getSpansByTraceId('t-30', 'p1')).toHaveLength(5);

        await command('DROP TABLE spans SYNC');
        await command(byTrace(spansTableDdl('spans')));
        await insertSpans('a', '2026-10-01 00:00:00', 100);
        const refused: string[] = [];
        const base = run();
        expect(await ensureLayout({ ...base, command: async (query, params) => {
          if (query.startsWith('EXCHANGE')) for (const del of [() => engine.purgeProject('p1'), () => engine.deleteSpansByTimeRange(range)]) await del().catch((err) => refused.push(String(err)));
          await base.command(query, params);
        } }, SPANS_BY_HOUR, FAST)).toBe(true);
        expect(refused).toHaveLength(2);
        for (const message of refused) expect(message).toContain('are paused while it moves');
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
      const engineOf = async () => (await rows<{ e: string }>("SELECT engine_full AS e FROM system.tables WHERE database = currentDatabase() AND name = 'spans'"))[0].e;
      const lockGone = async () => !(await tables()).some(ofMove);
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
              if (/^DROP TABLE IF EXISTS spans_move_copy/.test(query)) {
                const name = /spans_move_copy\w+/.exec(query)![0];
                if (query.includes('SETTINGS')) throw new Error('Unknown setting max_table_size_to_drop');
                if ((await tables()).includes(name) && (await content(name)).length > 0) throw new Error('size (60 GB) is greater than max_[table/partition]_size_to_drop');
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
        const runner = around(/CREATE TABLE\s+spans_(repartition_new|move_copy)/, { before: async () => { await deleteSeed('b', 0); await pause(1_200); } });
        const first = await ensureLayout(runner, PLAIN, { ...FAST, afterCopy: async () => { await command('SYSTEM START MERGES spans'); await mutationsDone(); } }).catch(() => false);
        // It waits for the delete without refusing others.
        expect(await repartitionPending(run(), 'spans')).toBe(false);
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

      it.each(['before', 'after'] as const)('a lightweight delete right %s the swap holds, and an update holds or is reported', async (when) => {
        await seedSmall();
        const runner = around(/^EXCHANGE/, { [when]: async () => {
          await command("DELETE FROM spans WHERE startsWith(span_id, 'b-')");
          await command("ALTER TABLE spans UPDATE attributes = 'redacted' WHERE startsWith(span_id, 'a-') SETTINGS mutations_sync = 1");
        } });
        const messages: string[] = [];
        expect(await ensureLayout(runner, PLAIN, { ...FAST, log: (m) => messages.push(m) })).toBe(true);
        await mutationsDone();
        expect(await seeds()).toEqual({ a: 200 });
        const [{ n }] = await rows<{ n: string }>("SELECT countIf(attributes = 'redacted') AS n FROM spans");
        expect({ n, told: messages.some((m) => m.includes('run it again') && m.includes('redacted')) }).toEqual(when === 'after' ? { n: '200', told: false } : { n: '0', told: true });
      });

      it('keeps the same rows sent again right before and right after the swap', async () => {
        await seedSmall();
        const again = () => insertSpans('dup', '2026-10-01 00:00:00', 20);
        expect(await ensureLayout(around(/^EXCHANGE/, { before: again, after: again }), PLAIN, FAST)).toBe(true);
        expect(await seeds()).toEqual({ a: 200, b: 200, dup: 40 });
      });

      it('a day dropped by the retention during the move stays away', async () => {
        for (const when of ['first', 'last', 'after'] as const) {
          for (const name of await tables()) await command(`DROP TABLE IF EXISTS ${name} SYNC`);
          await seedSmall();
          const drop = () => command("ALTER TABLE spans DROP PARTITION ID '20261001'");
          const runner = when === 'first' ? around(/(REPLACE|ATTACH) PARTITION ID '20261002'/, { before: drop }) : when === 'after' ? around(/^EXCHANGE/, { after: drop }) : run();
          expect(await ensureLayout(runner, PLAIN, { ...FAST, ...(when === 'last' ? { afterCopy: async () => { await drop(); } } : {}) })).toBe(true);
          expect(await seeds(), when).toEqual({ b: 200 });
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
            if (/^INSERT INTO spans_move_stage/.test(query)) {
              dead = true;
              // Goes on in the server, for two seconds.
              base.command(`${query} AND sleepEachRow(0.01) = 0`, params, signal, id).catch((err) => { leftover = String(err); });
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
        expect(await ensureLayout(run(), PLAIN, FAST)).toBe(true);
        await pause(2_000);
        expect(await seeds()).toEqual({ a: 200, b: 200 });
        expect(leftover).toMatch(/ended|cancelled/i);
        expect(await tables()).toEqual(['spans']);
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
          expect((await tables()).filter(ofMove)).toEqual([]);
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

      it('gives up when the disk fills up halfway, for longer every time, and says so every time', async () => {
        await seedSmall();
        let full = false;
        const base = run();
        let copies = 0;
        // Full once a partition is copied, and empty again once the copy is gone: as a disk that is a little too small.
        const disk: RepartitionRunner = {
          command: async (query, params, signal, id) => {
            if (/(REPLACE|ATTACH) PARTITION/.test(query)) copies++;
            await base.command(query, params, signal, id);
            if (/(REPLACE|ATTACH) PARTITION/.test(query)) full = true;
            if (query.startsWith('DROP TABLE')) full = (await tables()).some((t) => /_new|_copy/.test(t));
          },
          rows: async <T>(query: string, params?: Record<string, unknown>) => (full && query.includes('system.disks') ? [{ free: 1 }] as T[] : base.rows<T>(query, params)),
        };
        const messages: string[] = [];
        const options = { ...FAST, giveUpMs: 4_000, log: (m: string) => messages.push(m) };
        expect(await ensureLayout(disk, PLAIN, options)).toBe(false);
        const [begun, copied] = [Date.now(), copies];
        expect(copied).toBeGreaterThan(0);
        expect(messages.filter((m) => m.includes('GiB'))).toHaveLength(1);
        expect((await tables()).filter((t) => t !== 'spans_move_wait')).toEqual(['spans']);
        // For every process.
        for (let i = 0; i < 3; i++) expect(await ensureLayout(i === 0 ? run() : disk, PLAIN, options)).toBe(false);
        expect(copies).toBe(copied);

        await pause(Math.max(0, begun + 5_000 - Date.now()));
        expect(await ensureLayout(disk, PLAIN, options)).toBe(false);
        expect(copies).toBeGreaterThan(copied);
        expect(messages.filter((m) => m.includes('GiB'))).toHaveLength(2);
        expect(await rows('SELECT count() AS n FROM spans_move_wait WHERE until > now() + 5')).toEqual([{ n: '1' }]);
        expect(await seeds()).toEqual({ a: 200, b: 200 });

        await command('DROP TABLE spans_move_wait SYNC');
        expect(await ensureLayout(run(), PLAIN, options)).toBe(true);
        expect(await tables()).toEqual(['spans']);
      });

      it('never refuses deletes for a table that does not move, whatever the processes and deletes', async () => {
        const changes = { custom: "ALTER TABLE spans ADD COLUMN mine String DEFAULT ''", full: null };
        for (const [why, change] of Object.entries(changes)) {
          for (const stuck of [true, false]) {
            for (const name of await tables()) await command(`DROP TABLE IF EXISTS ${name} SYNC`);
            await seedSmall();
            if (change) await command(change);
            if (stuck) {
              await command('SYSTEM STOP MERGES spans');
              await deleteSeed('x', 0);
            }
            const engines = await Promise.all([0, 1, 2].map(() => startEngine({
              staleMs: 1_000, retryMs: 100, skippedRetryMs: 100, deleteWaitMs: 1_000, ...(why === 'full' ? { freeSpaceFactor: 1e15 } : {}),
            })));
            let refused = 0;
            let asked = 0;
            for (const end = Date.now() + 4_000; Date.now() < end; asked++) {
              if (await repartitionPending(run(), 'spans')) refused++;
              await pause(10);
            }
            for (const engine of engines) await engine.disconnect();
            for (const engine of engines) await engine.repartitionSettled();
            await command('SYSTEM START MERGES spans');
            expect(refused, `${why}, stuck ${stuck}: refused of ${asked}`).toBe(0);
            expect((await layout()).s).toBe(OLD_SPANS_SORTING_KEY);
          }
        }
      }, 120_000);

      it('with autoRepartition off it ends a move that was begun, and begins none', async () => {
        for (const [match, sorting] of [[/^EXCHANGE/, SPANS_SORTING_KEY], [/(REPLACE|ATTACH) PARTITION/, OLD_SPANS_SORTING_KEY], [null, OLD_SPANS_SORTING_KEY]] as const) {
          for (const name of await tables()) await command(`DROP TABLE IF EXISTS ${name} SYNC`);
          await seedSmall();
          if (match) {
            await expect(ensureLayout(around(match, { before: () => insertSpans('late', '2026-10-01 00:00:00', 30), after: async () => { throw new Error('killed'); } }), PLAIN, FAST)).rejects.toThrow('killed');
          }
          const engine = new ClickHouseEngine(config, { insertFlushMs: 20, traceSummaryFlushMs: 0, spanTotals: false, tracesByHour: false, autoRepartition: false, repartitionOptions: { ...FAST, retryMs: 200 } });
          await engine.connect();
          try {
            await engine.initialize();
            await expect.poll(lockGone, { timeout: 30_000 }).toBe(true);
            expect((await layout()).s).toBe(sorting);
            expect(await seeds()).toEqual({ a: 200, b: 200, ...(match ? { late: 30 } : {}) });
            await engine.purgeProject('p1');
          } finally {
            await engine.disconnect();
          }
        }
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

      it('a merge between two reads of one statement changes nothing', async () => {
        // A statement that reads a table several times may see other parts each time. Here the first two such reads of the table that is
        // written to see the parts they ask for, and the others find them merged away, as when the merge ends in between.
        await seedSmall();
        const base = run();
        let old = 'spans';
        const merged: RepartitionRunner = {
          ...base,
          command: async (query, params, signal, id) => {
            const listed = '_part IN {parts:Array(String)}';
            let read = 0;
            const torn = query.includes(`FROM ${old} `) ? query.replaceAll(listed, (found) => (read++ < 2 ? found : "_part IN ('gone')")) : query;
            await base.command(torn, params, signal, id);
            const swap = /^EXCHANGE TABLES spans AND (\w+)/.exec(query);
            if (swap) old = swap[1];
          },
        };
        await ensureLayout(merged, PLAIN, { ...FAST, afterCopy: () => insertSpans('late', '2026-10-01 00:00:00', 5).then(() => undefined) });
        expect(await seeds()).toEqual({ a: 200, b: 200, late: 5 });
      });

      it('merges beside every statement change nothing', async () => {
        for (let i = 0; i < 4; i++) {
          for (const name of await tables()) await command(`DROP TABLE IF EXISTS ${name} SYNC`);
          await seedSmall();
          const base = run();
          let old = 'spans';
          let written = 0;
          let going = true;
          const writer = (async () => {
            for (; going; written++) {
              await insertSpans(`w${written % 3}`, `2026-10-0${1 + (written % 2)} 00:00:00`, 5, written);
              await pause(10);
            }
          })();
          const merges: Promise<unknown>[] = [];
          const merging: RepartitionRunner = {
            rows: base.rows,
            command: async (query, params, signal, id) => {
              for (const table of new Set([old, 'spans'])) merges.push(pause(Math.random() * 30).then(() => command(`OPTIMIZE TABLE ${table} FINAL`)).catch(() => undefined));
              await base.command(query, params, signal, id);
              const swap = /^EXCHANGE TABLES spans AND (\w+)/.exec(query);
              if (swap) old = swap[1];
            },
          };
          const moved = await ensureLayout(merging, PLAIN, FAST).finally(() => { going = false; });
          await writer;
          expect(moved).toBe(true);
          await Promise.all(merges);
          const { a, b, ...rest } = await seeds();
          expect({ a, b, written: Object.values(rest).reduce((x, y) => x + y, 0) }).toEqual({ a: 200, b: 200, written: written * 5 });
          expect(await rows('SELECT count() AS n FROM (SELECT 1 FROM spans GROUP BY span_id, ingested_at HAVING count() > 1)')).toEqual([{ n: '0' }]);
          expect(await tables()).toEqual(['spans']);
        }
      }, 300_000);

      /** A mover that stops right before its statement number `at` and sends it only when `wake` is called. */
      const sleeper = (at: number | RegExp, beforeSwap?: () => Promise<unknown>) => {
        const base = run();
        let wake!: () => void;
        const woken = new Promise<void>((resolve) => { wake = resolve; });
        let fellAsleep!: (asleep: boolean) => void;
        const asleep = new Promise<boolean>((resolve) => { fellAsleep = resolve; });
        let n = 0;
        let slept = false;
        let sent = '';
        const runner: RepartitionRunner = {
          rows: base.rows,
          command: async (query, params, signal, id) => {
            if (!slept && (typeof at === 'number' ? n++ === at : at.test(query))) {
              slept = true;
              sent = query;
              fellAsleep(true);
              await woken;
            } else if (query.startsWith('EXCHANGE')) {
              await beforeSwap?.();
            }
            await base.command(query, params, signal, id);
          },
        };
        const ended = ensureLayout(runner, PLAIN, { ...FAST, heartbeatMs: 1e9 }).then(() => 'done', () => 'failed').finally(() => fellAsleep(false));
        return { asleep, wake, ended, sent: () => sent };
      };

      it.each([
        ['insert into the copy', /^INSERT INTO spans_(repartition_new|move_stage)/, /^(INSERT INTO spans_repartition_new|EXCHANGE)/, 0],
        ['swap', /^EXCHANGE/, /^DROP TABLE IF EXISTS spans_(repartition_new|move_copy)/, 400],
        ['drop of the copy', /^DROP TABLE IF EXISTS spans_(repartition_new|move_\w+)/, /^EXCHANGE/, 'after'],
        ['last rows', /^ALTER TABLE spans ATTACH PARTITION|MOVE PARTITION/, /^DROP TABLE IF EXISTS spans_move_(delta|copy)/, 400],
      ] as const)('a mover that wakes up after another took over does no harm: %s', async (_name, asleepAt, wokenAt, when) => {
        await seedSmall();
        const base = run();
        // Rows for a delta before and after the swap.
        let sends = 0;
        const busy = async () => { sends++; await insertSpans('late', '2026-10-01 00:00:00', 70, sends); };
        const first = sleeper(asleepAt, busy);
        const writer = (async () => { while (!(await tables()).some(ofMove)) await pause(2); for (let i = 0; i < 4; i++) { await busy(); await pause(150); } })();
        const asleep = await Promise.race([first.asleep, pause(40_000)]);
        await writer;
        expect(asleep).toBe(true);
        await pause(600);
        let woke = false;
        const wakeUp = async () => { woke = true; first.wake(); await pause(when === 'after' ? 400 : when); };
        const second = around(wokenAt, when === 'after' ? { before: busy, after: wakeUp } : { before: async () => { await busy(); await wakeUp(); } });
        await ensureLayout(second, PLAIN, FAST).catch(() => false);
        if (!woke) await wakeUp();
        await first.ended;
        await expect.poll(() => ensureLayout(base, PLAIN, FAST).catch(() => false), { timeout: 30_000, interval: 100 }).toBe(true);
        expect(await seeds()).toEqual({ a: 200, b: 200, late: 70 * sends });
        expect(await layout()).toEqual(MOVED);
      });

      describe('when the ClickHouse server may be killed at any moment', () => {
        /**
         * Parts with rows that are gone, but that nothing covers: those come back to life when the server is killed before it has
         * removed their files. REPLACE PARTITION and MOVE PARTITION leave such parts, DROP PARTITION and merges do not.
         */
        const zombies = async (): Promise<string[]> => {
          const parts = await rows<{ t: string; pid: string; name: string; min: string; max: string; level: number; active: number; n: string; version: string }>(
            `SELECT table AS t, partition_id AS pid, name, min_block_number AS min, max_block_number AS max, level, active, rows AS n, data_version AS version
             FROM system.parts WHERE database = currentDatabase() AND (table = 'spans' OR table LIKE 'spans_move_%')`);
          return parts.filter((p) => !Number(p.active) && Number(p.n) > 0 && !parts.some((q) => q !== p && q.t === p.t && q.pid === p.pid
            && Number(q.min) <= Number(p.min) && Number(q.max) >= Number(p.max) && (q.level > p.level || Number(q.version) > Number(p.version)))).map((p) => `${p.t} ${p.name}`);
        };

        it('no table of a move gives up rows that could come back, nor does the live table', async () => {
          await seedSmall();
          await insertSpans('x', '2026-10-01 00:00:00', 30);
          const found = new Set<string>();
          const base = run();
          const watched: RepartitionRunner = { ...base, command: async (query, params, signal, id) => {
            if (query.startsWith('EXCHANGE')) await insertSpans('late', '2026-10-01 00:00:00', 5);
            await base.command(query, params, signal, id);
            for (const part of await zombies()) found.add(`${part.replace(/_[0-9a-f]{12}(_\d+)?/, '')} after ${query.slice(0, 80).replace(/[0-9a-f]{12}/g, '')}`);
          } };
          // So that the first day is copied twice.
          expect(await ensureLayout(watched, PLAIN, { ...FAST, afterCopy: async () => { await deleteSeed('x'); await insertSpans('b', '2026-10-02 00:00:00', 7); } })).toBe(true);
          expect([...found]).toEqual([]);
          expect(await seeds()).toEqual({ a: 200, b: 207, late: 5 });
        });

        it.each(['before', 'after'] as const)('the last rows are added once when all ends right %s they reach the live table, whatever is sent again', async (when) => {
          await seedSmall();
          const same = () => insertSpans('late', '2026-10-01 00:00:00', 5);
          const base = run();
          let dead = false;
          const dying: RepartitionRunner = { rows: (query, params) => (dead ? Promise.reject(new Error('dead')) : base.rows(query, params)), command: async (query, params, signal, id) => {
            if (dead) throw new Error('dead');
            if (query.startsWith('EXCHANGE')) await same();
            const last = /^ALTER TABLE spans ATTACH PARTITION|MOVE PARTITION/.test(query);
            if (last && when === 'before') { dead = true; throw new Error('dead'); }
            await base.command(query, params, signal, id);
            if (last) { dead = true; throw new Error('dead'); }
            if (query.startsWith('EXCHANGE')) await same(); // the same rows again, from a client
          } };
          await expect(ensureLayout(dying, PLAIN, { ...FAST, heartbeatMs: 1e9 })).rejects.toThrow('dead');
          const delta = (await tables()).find((t) => t.startsWith('spans_move_delta'))!;
          if (when === 'after') {
            // As a killed server leaves it: what went to the live table is here too.
            expect(await seeds()).toMatchObject({ late: 10 });
            if ((await content(delta)).length === 0) await command(`INSERT INTO ${delta} SELECT * FROM spans WHERE startsWith(span_id, 'late-') LIMIT 5`);
          }
          await same();
          await pause(600);
          expect(await ensureLayout(run(), PLAIN, FAST)).toBe(true);
          expect(await seeds()).toEqual({ a: 200, b: 200, late: 15 });
          const [{ q }] = await rows<{ q: string }>("SELECT create_table_query AS q FROM system.tables WHERE database = currentDatabase() AND name = 'spans'");
          expect(q).not.toMatch(/max_bytes_to_merge|finished_mutations/);
        });
      });

      it.each(['before', 'after'] as const)('keeps every row when a move of 1.9.1 wakes up and swaps right %s its tables are taken', async (when) => {
        // Its copy is complete but for the rows written since, and it was about to swap.
        await command(byTrace(spansTableDdl('spans', false, { totals: false })).replace('PARTITION BY toYYYYMMDD(time)', 'PARTITION BY toYYYYMM(time)'));
        await insertSpans('a', '2026-10-01 00:00:00', 200);
        await command(byTrace(spansTableDdl(newTable('spans'), false, { totals: false })));
        await command(`INSERT INTO ${newTable('spans')} SELECT * FROM spans`);
        for (const name of ['stage', 'done']) await command(`CREATE TABLE spans_repartition_${name} (day UInt32) ENGINE = MergeTree ORDER BY day`);
        await insertSpans('late', '2026-10-01 00:00:00', 20);
        const swap = () => command(`EXCHANGE TABLES spans AND ${newTable('spans')}`).catch(() => undefined);
        const taking = around(/^(RENAME TABLE spans_repartition_new|DROP TABLE IF EXISTS spans_repartition_new)/, { [when]: swap });
        await ensureLayout(taking, PLAIN, FAST).catch(() => false);
        await expect.poll(() => ensureLayout(run(), PLAIN, FAST).catch(() => false), { timeout: 30_000 }).toBe(true);
        expect(await seeds()).toEqual({ a: 200, late: 20 });
        expect(await layout()).toEqual(MOVED);
        expect(await tables()).toEqual(['spans']);
      });

      it('a state table made late by a mover that slept changes nothing', async () => {
        await seedSmall();
        const first = sleeper(/^CREATE TABLE spans_move_state/);
        await first.asleep;
        await pause(600);
        let dead = false;
        const base = run();
        const second: RepartitionRunner = { rows: (query, params) => (dead ? Promise.reject(new Error('dead')) : base.rows(query, params)), command: async (query, params, signal, id) => {
          if (dead) throw new Error('dead');
          if (query.startsWith('EXCHANGE')) {
            await insertSpans('late', '2026-10-01 00:00:00', 25);
            first.wake();
            await first.ended;
          }
          await base.command(query, params, signal, id);
          if (query.startsWith('EXCHANGE')) { dead = true; throw new Error('dead'); }
        } };
        await ensureLayout(second, PLAIN, { ...FAST, heartbeatMs: 1e9 }).catch(() => false);
        await expect.poll(() => ensureLayout(run(), PLAIN, FAST).catch(() => false), { timeout: 20_000 }).toBe(true);
        expect(await seeds()).toEqual({ a: 200, b: 200, late: 25 });
        expect(await tables()).toEqual(['spans']);
      });

      it('gives the columns of this version to a table that an older one finished moving', async () => {
        await seedSmall();
        await command('ALTER TABLE spans DROP COLUMN ingested_at, DROP COLUMN duration_us');
        const engine = new ClickHouseEngine(config, { skipInitialize: true, insertFlushMs: 20 });
        await engine.connect();
        await expect(engine.getSpansByTraceId('t-1', 'p1')).rejects.toThrow(/ingested_at/);
        // Also where the move itself cannot begin.
        expect(await ensureLayout(run(), PLAIN, { ...FAST, freeSpaceFactor: 1e15 })).toBe(false);
        await insertSpans('new', '2026-10-01 00:00:00', 5);
        expect(await ensureLayout(run(), PLAIN, FAST)).toBe(true);
        expect(await seeds()).toEqual({ a: 200, b: 200, new: 5 });
        expect((await engine.getSpansByTraceId('t-1', 'p1')).length).toBeGreaterThan(0);
        await engine.disconnect();
      });

      it('gives its disk space back when it gets nowhere for long, and begins again later', async () => {
        await seedSmall();
        const messages: string[] = [];
        const options = { ...FAST, troubleMs: 1_500, giveUpMs: 2_000, log: (m: string) => messages.push(m) };
        const stuck = async () => { await command("ALTER TABLE spans DELETE WHERE throwIf(span_id = 'a-3') = 1"); };
        expect(await ensureLayout(run(), PLAIN, { ...options, afterCopy: stuck })).toBe(false);
        expect((await tables()).some((t) => t.startsWith('spans_move_copy'))).toBe(true);
        await expect.poll(async () => {
          expect(await ensureLayout(run(), PLAIN, options)).toBe(false);
          return (await tables()).filter((t) => t !== 'spans_move_wait');
        }, { timeout: 15_000, interval: 300 }).toEqual(['spans']);
        expect(messages.join()).toMatch(/Gave up moving spans.*a delete does not end/);
        expect(await repartitionPending(run(), 'spans')).toBe(false);
        await command('KILL MUTATION WHERE database = currentDatabase()');
        await expect.poll(() => ensureLayout(run(), PLAIN, options), { timeout: 20_000, interval: 300 }).toBe(true);
        expect(await seeds()).toEqual({ a: 200, b: 200 });
      });

      it.each([
        ['before its tables are renamed', /^RENAME TABLE spans_move_/],
        ['before its tables are dropped', /^DROP TABLE IF EXISTS spans_move_/],
      ])('keeps the last rows when a swap without an answer still runs while the move is given up, %s', async (_when, match) => {
        await seedSmall();
        const options = { ...FAST, troubleMs: 1_000, giveUpMs: 1_000 };
        await expect(ensureLayout(run(), PLAIN, { ...options, afterCopy: async () => { throw new Error('first trouble'); } })).rejects.toThrow('first trouble');
        await pause(2_200);
        const base = run();
        let lost = '';
        const runner: RepartitionRunner = { ...base, command: async (query, params, signal, id) => {
          if (query.startsWith('EXCHANGE')) {
            await insertSpans('late', '2026-10-01 00:00:00', 25);
            lost = query;
            throw new Error('socket hang up');
          }
          if (lost && match.test(query)) {
            const swap = lost;
            lost = '';
            await command(swap).catch(() => undefined);
          }
          await base.command(query, params, signal, id);
        } };
        await ensureLayout(runner, PLAIN, options).catch(() => false);
        await expect.poll(() => ensureLayout(run(), PLAIN, options).catch(() => false), { timeout: 30_000 }).toBe(true);
        expect(await seeds()).toEqual({ a: 200, b: 200, late: 25 });
        expect(await tables()).toEqual(['spans']);
        expect(await engineOf()).not.toMatch(/max_bytes_to_merge|finished_mutations/);
      });

      it.each(['looks at', 'drops'])('a mover that slept as it gave up harms nothing when it %s the tables of another around its swap', async (how) => {
        await seedSmall();
        const base = run();
        const gate = () => { let open!: () => void; const passed = new Promise<void>((resolve) => { open = resolve; }); return { passed, open }; };
        const [asleep, swapping, looked, swapped] = [gate(), gate(), gate(), gate()];
        let low = false;
        let givesUp = false;
        let slept = false;
        // The first one finds its disk full, and sleeps before it lists its tables, or before it drops or renames the first.
        const first: RepartitionRunner = {
          rows: async <T>(query: string, params?: Record<string, unknown>) => {
            if (query.includes('system.disks') && low) {
              givesUp = true;
              return [{ free: 1 }] as T[];
            }
            if (givesUp && !slept && how === 'looks at' && query.includes('startsWith(name, {prefix:String})')) {
              slept = true;
              asleep.open();
              await swapping.passed;
            }
            return base.rows<T>(query, params);
          },
          command: async (query, params, signal, id) => {
            if (givesUp && /^(DROP|RENAME) TABLE.* spans_move_(?!lock)/.test(query)) {
              if (how === 'drops' && !slept) {
                slept = true;
                asleep.open();
              }
              looked.open();
              await swapped.passed;
            }
            await base.command(query, params, signal, id);
            if (/(ATTACH|REPLACE) PARTITION/.test(query)) low = true;
          },
        };
        const a = ensureLayout(first, PLAIN, { ...FAST, heartbeatMs: 1e9 }).then(() => undefined, () => undefined).finally(() => { asleep.open(); looked.open(); });
        await asleep.passed;
        await pause(600);
        const b = ensureLayout(around(/^EXCHANGE/, {
          before: async () => {
            await insertSpans('late', '2026-10-01 00:00:00', 25);
            swapping.open();
            await Promise.race([looked.passed, pause(5_000)]);
          },
          after: async () => { swapped.open(); await pause(500); },
        }), PLAIN, FAST).then(() => undefined, () => undefined).finally(() => { swapping.open(); swapped.open(); });
        await Promise.all([a, b]);
        await command('DROP TABLE IF EXISTS spans_move_wait SYNC');
        await expect.poll(() => ensureLayout(run(), PLAIN, FAST).catch(() => false), { timeout: 30_000 }).toBe(true);
        expect(await seeds()).toEqual({ a: 200, b: 200, late: 25 });
        expect(await tables()).toEqual(['spans']);
        expect(await engineOf()).not.toMatch(/max_bytes_to_merge|finished_mutations/);
      });

      it('lets a table merge again that a move left without merges, but not one an operator stopped, nor under another move', async () => {
        const [big, small] = ['max_bytes_to_merge_at_max_space_in_pool', 'max_bytes_to_merge_at_min_space_in_pool'];
        // What a move sets, taken from one.
        await seedSmall();
        let stop = '';
        const base = run();
        await ensureLayout({ ...base, command: (query, ...rest) => { stop = /MODIFY SETTING (max_bytes_to_merge.*)/.exec(query)?.[1] ?? stop; return base.command(query, ...rest); } }, PLAIN, FAST);
        expect(stop).toContain(big);

        await command(`ALTER TABLE spans MODIFY SETTING ${stop}, finished_mutations_to_keep = 100000`);
        await command('CREATE TABLE spans_move_lock (owner String, beat_at DateTime64(3)) ENGINE = MergeTree ORDER BY beat_at');
        await command("INSERT INTO spans_move_lock SELECT 'other', now64(3)");
        expect(await ensureLayout(run(), PLAIN, { ...FAST, staleMs: 60_000 })).toBe(false);
        expect(await engineOf()).toContain(stop);
        await command('DROP TABLE spans_move_lock SYNC');
        expect(await ensureLayout(run(), PLAIN, FAST)).toBe(true);
        expect(await engineOf()).not.toMatch(/max_bytes_to_merge|finished_mutations/);
        expect(await tables()).toEqual(['spans']);

        await command(`ALTER TABLE spans MODIFY SETTING ${big} = 1, ${small} = 1, finished_mutations_to_keep = 500`);
        expect(await ensureLayout(run(), PLAIN, FAST)).toBe(true);
        expect(await engineOf()).toContain(`${big} = 1, ${small} = 1`);
        expect(await engineOf()).toContain('finished_mutations_to_keep = 500');
      });

      it('counts the time it got nowhere from its last progress', async () => {
        await seedSmall();
        await insertSpans('c', '2026-10-03 00:00:00', 10);
        const messages: string[] = [];
        const options = { ...FAST, troubleMs: 2_000, giveUpMs: 60_000, log: (m: string) => messages.push(m) };
        const failAt = (match: RegExp) => ensureLayout(around(match, { before: async () => { throw new Error('one short network error'); } }), PLAIN, options);
        await expect(failAt(/(ATTACH|REPLACE) PARTITION ID '20261002'/)).rejects.toThrow('network');
        await pause(3_200);
        // Two more days are copied, and only then does it fail again.
        await expect(failAt(/^EXCHANGE/)).rejects.toThrow('network');
        expect(messages.join()).not.toContain('Gave up');
        // From there on, new rows of a day it has already are no progress.
        await pause(3_200);
        await insertSpans('c', '2026-10-03 00:00:00', 5);
        await expect(failAt(/^EXCHANGE/)).rejects.toThrow('network');
        expect(messages.join()).toContain('Gave up');
        expect(await tables()).toEqual(['spans', 'spans_move_wait']);
        expect(await seeds()).toEqual({ a: 200, b: 200, c: 15 });
      });

      it('looks at the disk before it reads the table', async () => {
        await seedSmall();
        const read: string[] = [];
        const base = run();
        expect(await ensureLayout({ ...base, rows: (query, params) => { if (/FROM spans\b/.test(query)) read.push(query); return base.rows(query, params); } }, PLAIN, { ...FAST, freeSpaceFactor: 1e15 })).toBe(false);
        expect(read).toEqual([]);
      });

      it('does not begin where the time zone of the server changed since the data was written', async () => {
        await seedSmall();
        // What such a server answers: a day of a row is no longer the one its partition is named after.
        const there = (query: string) => (/^\s*(CREATE|ALTER)/.test(query) ? query : query.replaceAll('toYYYYMMDD(time)', "toYYYYMMDD(time, 'America/New_York')"));
        const base = run();
        const messages: string[] = [];
        let sent = 0;
        const runner: RepartitionRunner = {
          command: (query, ...rest) => { sent++; return base.command(there(query), ...rest); },
          rows: (query, ...rest) => base.rows(there(query), ...rest),
        };
        expect(await ensureLayout(runner, PLAIN, { ...FAST, log: (m) => messages.push(m) }).catch(() => false)).toBe(false);
        expect(messages.join()).toContain('time zone');
        expect(sent).toBe(0);
        expect(await tables()).toEqual(['spans']);
      });

      it('a lock left behind does not cut short the wait after a move was given up', async () => {
        await seedSmall();
        await command('CREATE TABLE spans_move_wait (until DateTime) ENGINE = MergeTree ORDER BY until');
        await command('INSERT INTO spans_move_wait SELECT now() + 86400');
        await command('CREATE TABLE spans_move_lock (owner String, beat_at DateTime64(3)) ENGINE = MergeTree ORDER BY beat_at');
        await pause(1_600);
        expect(await ensureLayout(run(), PLAIN, FAST)).toBe(false);
        expect(await tables()).toEqual(['spans', 'spans_move_wait']);
      });

      it('removes what a late move of 1.9.1 left empty', async () => {
        await command(spansTableDdl('spans', false, { totals: false }));
        for (const name of ['stage', 'done']) await command(`CREATE TABLE spans_repartition_${name} (day UInt32) ENGINE = MergeTree ORDER BY day`);
        expect(await ensureLayout(run(), PLAIN, FAST)).toBe(true);
        expect(await tables()).toEqual(['spans']);
      });

      describe('at every statement', () => {
        const seed = async () => {
          for (const name of await tables()) await command(`DROP TABLE IF EXISTS ${name} SYNC`);
          await seedSmall();
          await insertSpans('x', '2026-10-01 00:00:00', 30);
          await insertSpans('y', '2026-10-02 00:00:00', 30);
          await insertSpans('a', '2026-10-01 00:00:00', 10); // repeated rows
        };
        const statements = async (): Promise<number> => {
          await seed();
          const base = run();
          let total = 0;
          expect(await ensureLayout({ ...base, command: (...args) => { total++; return base.command(...args); } }, PLAIN, { ...FAST, heartbeatMs: 1e9, afterCopy: () => insertSpans('late', '2026-10-01 00:00:00', 5).then(() => undefined) })).toBe(true);
          expect(total).toBeGreaterThan(15);
          console.info(`${total} statements`);
          return total;
        };
        const finished = async (what: string, expected: Record<string, number>) => {
          // Restarted at once, so that the lock still looks held, and again until it is over.
          await expect.poll(() => ensureLayout(run(), PLAIN, FAST).catch(() => false), { timeout: 40_000, interval: 100 }).toBe(true);
          await mutationsDone();
          expect(await seeds(), what).toEqual(expected);
          expect(await layout(), what).toEqual(MOVED);
          expect(await repartitionPending(run(), 'spans')).toBe(false);
        };

        it('killed, with merges, inserts, repeated rows and deletes going on, it ends with the exact rows', async () => {
          const total = await statements();
          for (let kill = 0; kill <= total; kill += STATEMENT_STEP) {
            await seed();
            const base = run();
            let dead = false;
            let n = 0;
            let busy = false;
            let old = 'spans';
            const merges: Promise<unknown>[] = [];
            const mortal: RepartitionRunner = {
              rows: (query, params) => (dead ? Promise.reject(new Error('dead')) : base.rows(query, params)),
              command: async (query, params, signal, id) => {
                if (dead) throw new Error('dead');
                merges.push(command(`OPTIMIZE TABLE ${old} FINAL`).catch(() => undefined));
                if (n++ === kill) {
                  // The process dies; the server still does what it was told.
                  dead = true;
                  await base.command(query, params, signal, id);
                  throw new Error('killed');
                }
                // While it runs: a client sends rows, and a process that does not know of the move deletes some.
                if (!busy && n === Math.max(1, kill - 1)) {
                  busy = true;
                  await insertSpans('during', '2026-10-01 00:00:00', 5);
                  await insertSpans('a', '2026-10-01 00:00:00', 2);
                  if (kill % 2 === 0) await deleteSeed('x', 0);
                }
                await base.command(query, params, signal, id);
                const swap = /^EXCHANGE TABLES spans AND (\w+)/.exec(query);
                if (swap) old = swap[1];
              },
            };
            await ensureLayout(mortal, PLAIN, { ...FAST, heartbeatMs: 1e9 }).catch(() => false);
            await insertSpans('after', '2026-10-02 00:00:00', 5);
            await insertSpans('b', '2026-10-02 00:00:00', 3);
            await deleteSeed('y', 0);
            await Promise.all(merges);
            await finished(`kill ${kill} of ${total}`, { a: busy ? 212 : 210, after: 5, b: 203, ...(busy ? { during: 5 } : {}), ...(busy && kill % 2 === 0 ? {} : { x: 30 }) });
            expect(await tables(), `kill ${kill}`).toEqual(['spans']);
          }
        }, 1_800_000);

        it('asleep until another mover is anywhere in its work, it ends with the exact rows', async () => {
          const total = await statements();
          for (let at = 0; at < total; at += STATEMENT_STEP) {
            await seed();
            const first = sleeper(at);
            const asleep = await Promise.race([first.asleep, pause(30_000)]);
            await insertSpans('during', '2026-10-01 00:00:00', 5);
            await pause(600);
            const base = run();
            // Another moment of the second mover every time, early and late ones.
            const wakeAt = (at * 7 + 3) % total;
            let n = 0;
            let woken = false;
            await ensureLayout({ ...base, command: async (...args) => {
              if (n++ === wakeAt) {
                woken = true;
                await insertSpans('a', '2026-10-01 00:00:00', 2);
                await deleteSeed('x', 0);
                first.wake();
                await pause(50);
              }
              await base.command(...args);
            } }, PLAIN, FAST).catch(() => false);
            first.wake();
            await first.ended;
            await insertSpans('b', '2026-10-02 00:00:00', 3);
            await finished(`asleep ${asleep} at ${at} of ${total} (${first.sent().slice(0, 60)}), woken at ${wakeAt}`, { a: woken ? 212 : 210, b: 203, during: 5, ...(woken ? {} : { x: 30 }), y: 30 });
          }
        }, 1_800_000);
      });
    });
  });
});
