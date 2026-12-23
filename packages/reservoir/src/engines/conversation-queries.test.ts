import { describe, expect, it } from 'vitest';
import { normalizeSpanConversationsParams, normalizeSpanConversationTurnsParams } from '../core/normalize.js';
import { spanConversationsSql as timescaleList, spanConversationTurnsSql as timescaleTurns } from './timescale/conversation-queries.js';
import { spanConversationsSql as clickhouseList, spanConversationTurnsSql as clickhouseTurns } from './clickhouse/conversation-queries.js';
import { escapeRegex } from './mongodb/text-query.js';
import { spanConversationsPipeline, spanConversationTurnsPipeline } from './mongodb/conversation-queries.js';
import { normalizeSpanModelsParams, normalizeSpanTokenUsageParams } from '../core/normalize.js';
import { spanTokenUsageSql as usageTimescale, spanModelsSql as modelsTimescale } from './timescale/conversation-queries.js';
import { spanTokenUsageSql as usageClickhouse, spanModelsSql as modelsClickhouse } from './clickhouse/conversation-queries.js';
import { spanTokenUsagePipeline as usageMongo } from './mongodb/conversation-queries.js';

const base = { projectId: 'p1', from: new Date('2026-01-01T10:00:00Z'), to: new Date('2026-01-01T11:00:00Z') };
const HOSTILE = `x'; DROP TABLE spans; --%_\\"`;
const list = normalizeSpanConversationsParams({ ...base, search: HOSTILE, service: [HOSTILE], sortBy: 'tokens' });
const turns = normalizeSpanConversationTurnsParams({ ...base, conversationId: HOSTILE });

describe('timescale conversation queries', () => {
  it('bind every value and give each query only the parameters it uses', () => {
    const { list: l, total } = timescaleList('public', list);
    const t = timescaleTurns('public', turns);
    for (const q of [l, total, t.turns, t.total]) {
      expect(q.query).not.toContain('DROP TABLE');
      const used = new Set([...(q.query as string).matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
      expect([...used].sort((a, b) => a - b)).toEqual(Array.from({ length: q.parameters!.length }, (_, i) => i + 1));
    }
    expect(l.parameters).toContain(HOSTILE);
    expect(t.turns.parameters).toContain(HOSTILE);
  });

  it('reads one project and range, sorts by the key then the id in byte order', () => {
    const { list: l, total } = timescaleList('public', list);
    expect(l.query).toContain('s.project_id = $1');
    expect(l.query).toMatch(/s.time >= \$2 AND s.time <= \$3/);
    expect(l.query).toContain('ORDER BY (input_tokens + output_tokens) DESC, cid COLLATE "C" ASC');
    expect(total.query).toContain('GROUP BY cid LIMIT');
    expect(l.query).not.toContain('SELECT *, attributes');
  });
});

describe('clickhouse conversation queries', () => {
  it('bind every value as a parameter', () => {
    const { list: l, total } = clickhouseList(list);
    const t = clickhouseTurns(turns);
    for (const q of [l, total, t.turns, t.total]) {
      expect(q.query).not.toContain('DROP TABLE');
      expect(q.query).not.toContain('gen_ai.');
    }
    expect(l.parameters![0]).toMatchObject({ p_search: HOSTILE, p_svc: [HOSTILE], p_pid: 'p1', p_limit: 50, p_offset: 0 });
    expect(t.turns.parameters![0]).toMatchObject({ p_conv: HOSTILE });
  });

  it('rejects rows by a substring test before any JSON is parsed, and never returns attributes', () => {
    const { list: l } = clickhouseList(list);
    expect(l.query).toContain('position(attributes, {p_needle:String}) > 0');
    expect(l.query.indexOf('position(attributes')).toBeGreaterThan(l.query.indexOf('FROM spans WHERE'));
    expect(l.query).toContain('ORDER BY input_tokens + output_tokens DESC, cid ASC');
    const outer = l.query.slice(0, l.query.indexOf('FROM (SELECT cid'));
    expect(outer).not.toMatch(/attributes/);
  });
});

describe('mongodb conversation pipelines', () => {
  it('start on the project and time index and keep values out of the stage names', () => {
    const { list: l, total } = spanConversationsPipeline(list);
    expect(l[0]).toEqual({ $match: expect.objectContaining({ project_id: 'p1', service_name: HOSTILE }) });
    expect(l[0].$match.time).toEqual({ $gte: base.from, $lte: base.to });
    expect(total[0]).toEqual(l[0]);
    expect(l[2].$match.cid.$regex).toBe(escapeRegex(HOSTILE));
    const t = spanConversationTurnsPipeline(turns);
    expect(t.turns[0].$match.project_id).toBe('p1');
    expect(JSON.stringify(t.turns)).toContain('"$eq"');
  });
});

describe('conversation queries over several projects', () => {
  const many = { ...base, projectId: ['p1', 'p2'] };
  const mList = normalizeSpanConversationsParams({ ...many, search: HOSTILE });
  const mTurns = normalizeSpanConversationTurnsParams({ ...many, conversationId: HOSTILE });
  const single = normalizeSpanConversationsParams(base);
  const singleTurns = normalizeSpanConversationTurnsParams({ ...base, conversationId: 'c' });

  it('a list of one reads exactly as the plain project id', () => {
    const one = normalizeSpanConversationsParams({ ...base, projectId: ['p1'] });
    expect(timescaleList('public', one)).toEqual(timescaleList('public', single));
    expect(clickhouseList(one)).toEqual(clickhouseList(single));
    expect(spanConversationsPipeline(one)).toEqual(spanConversationsPipeline(single));
    const oneTurns = normalizeSpanConversationTurnsParams({ ...base, projectId: ['p1', 'p1'], conversationId: 'c' });
    expect(timescaleTurns('public', oneTurns)).toEqual(timescaleTurns('public', singleTurns));
    expect(clickhouseTurns(oneTurns)).toEqual(clickhouseTurns(singleTurns));
    expect(spanConversationTurnsPipeline(oneTurns)).toEqual(spanConversationTurnsPipeline(singleTurns));
  });

  it('timescale: ANY over the projects, a turn per project and trace, every value bound', () => {
    const { list: l, total } = timescaleList('public', mList);
    const t = timescaleTurns('public', mTurns);
    expect(l.query).toContain('s.project_id = ANY($1)');
    expect(l.query).toContain('COUNT(DISTINCT (pid, trace_id))');
    expect(l.query).toContain('(array_agg(pid ORDER BY time, trace_id COLLATE "C", pid COLLATE "C"))[1] AS first_project');
    expect(l.query).toContain('array_agg(DISTINCT pid) AS project_ids');
    expect(l.parameters![0]).toEqual(['p1', 'p2']);
    expect(total.query).not.toContain('pid');
    expect(t.turns.query).toContain('GROUP BY pid, trace_id');
    expect(t.turns.query).toContain('ORDER BY started_at ASC, trace_id COLLATE "C" ASC, pid COLLATE "C" ASC');
    expect(t.total.query).toContain('COUNT(DISTINCT (pid, trace_id))');
    for (const q of [l, total, t.turns, t.total]) {
      expect(q.query).not.toContain('DROP TABLE');
      const used = new Set([...(q.query as string).matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
      expect([...used].sort((a, b) => a - b)).toEqual(Array.from({ length: q.parameters!.length }, (_, i) => i + 1));
    }
  });

  it('clickhouse: an IN list, a turn per project and trace', () => {
    const { list: l, total } = clickhouseList(mList);
    const t = clickhouseTurns(mTurns);
    expect(l.query).toContain('project_id IN {p_pid:Array(String)}');
    expect(l.query).toContain('uniqExact(pid, trace_id) AS turns');
    expect(l.query).toContain('argMin(pid, (time, trace_id, pid)) AS first_project, groupUniqArray(pid) AS project_ids');
    expect(l.parameters![0]).toMatchObject({ p_pid: ['p1', 'p2'] });
    expect(total.query).toContain('project_id IN {p_pid:Array(String)}');
    expect(t.turns.query).toContain('GROUP BY pid, trace_id ORDER BY started_ms DESC, trace_id DESC, pid DESC');
    expect(t.total.query).toContain('uniqExact(pid, trace_id) AS turns');
  });

  it('mongodb: $in, the project in the turn group and the first-turn key', () => {
    const { list: l } = spanConversationsPipeline(mList);
    expect(l[0].$match.project_id).toEqual({ $in: ['p1', 'p2'] });
    const groups = l.filter((stage) => stage.$group).map((stage) => stage.$group);
    expect(groups[0]._id).toEqual({ c: '$cid', t: '$trace_id', p: '$project_id' });
    expect(groups[1].firstSpan).toEqual({ $min: { at: '$first', trace: '$_id.t', project: '$_id.p' } });
    expect(groups[1].projects).toEqual({ $addToSet: '$_id.p' });
    const t = spanConversationTurnsPipeline(mTurns);
    expect(t.turns.find((stage) => stage.$group)!.$group._id).toEqual({ t: '$trace_id', p: '$project_id' });
    expect(t.turns.at(-1)).toEqual({ $sort: { started: 1, '_id.t': 1, '_id.p': 1 } });
  });
});

describe('token usage queries', () => {
  const scope = normalizeSpanTokenUsageParams({ ...base, service: [HOSTILE], conversationIds: [HOSTILE], groupByTrace: true, contextThresholds: [200_000, 100, 100] });
  const models = normalizeSpanModelsParams({ projectId: HOSTILE, from: base.from, to: base.to });

  it('binds every value of the timescale and clickhouse reads', () => {
    for (const q of [usageTimescale('public', scope), usageClickhouse(scope), modelsTimescale('public', models), modelsClickhouse(models)]) {
      expect(q.query).not.toContain(HOSTILE);
      expect(JSON.stringify(q.parameters)).toContain(JSON.stringify(HOSTILE).slice(1, -1));
    }
  });

  it('dedupes and sorts the thresholds and reads the ids with one pipeline', () => {
    expect(scope.contextThresholds).toEqual([100, 200_000]);
    expect(JSON.stringify(usageMongo(scope))).toContain('"$literal":[100,200000]');
    expect(usageMongo(scope).filter((stage) => '$group' in stage)).toHaveLength(1);
  });
});
