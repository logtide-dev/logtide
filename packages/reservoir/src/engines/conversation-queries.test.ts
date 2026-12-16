import { describe, expect, it } from 'vitest';
import { normalizeSpanConversationsParams, normalizeSpanConversationTurnsParams } from '../core/normalize.js';
import { spanConversationsSql as timescaleList, spanConversationTurnsSql as timescaleTurns } from './timescale/conversation-queries.js';
import { spanConversationsSql as clickhouseList, spanConversationTurnsSql as clickhouseTurns } from './clickhouse/conversation-queries.js';
import { escapeRegex } from './mongodb/text-query.js';
import { spanConversationsPipeline, spanConversationTurnsPipeline } from './mongodb/conversation-queries.js';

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
      expect(q.query).not.toContain('gen_ai');
      const used = new Set([...(q.query as string).matchAll(/\$(\d+)/g)].map((m) => Number(m[1])));
      expect([...used].sort((a, b) => a - b)).toEqual(Array.from({ length: q.parameters!.length }, (_, i) => i + 1));
    }
    expect(l.parameters).toContain(HOSTILE);
    expect(t.turns.parameters).toContain(HOSTILE);
  });

  it('reads one project and range, sorts by the key then the id in byte order', () => {
    const { list: l, total } = timescaleList('public', list);
    expect(l.query).toContain('project_id = $1');
    expect(l.query).toMatch(/time >= \$2 AND time <= \$3/);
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
