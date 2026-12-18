import { describe, expect, it } from 'vitest';
import { ATTRIBUTES_INDEX_SQL, attributeIndexHint } from './attribute-index.js';
import { spansTableDdl, spansTableUpgrades } from './daily-tables.js';
import { compileJsonFilters } from './json-path.js';

const hint = (key: string, values: string[]) => {
  const params: Record<string, unknown> = {};
  return { sql: attributeIndexHint(key, values, 'h', params), params };
};

describe('attribute skip index', () => {
  it('the hint reads the expression of the index, in both table definitions', () => {
    const expression = /^idx_spans_attributes (.+) TYPE bloom_filter/.exec(ATTRIBUTES_INDEX_SQL)![1];
    expect(hint('user.id', ['x']).sql).toContain(`indexHint(hasAny(${expression}, `);
    expect(expression).not.toContain('->');
    expect(spansTableDdl('spans')).toContain(`INDEX ${ATTRIBUTES_INDEX_SQL}`);
    expect(spansTableUpgrades('spans').join('\n')).toContain(`ADD INDEX IF NOT EXISTS ${ATTRIBUTES_INDEX_SQL}`);
    // A mutation over the whole table is never queued by an upgrade.
    expect(spansTableUpgrades('spans').join('\n')).not.toContain('MATERIALIZE');
  });

  it('asks for the value as JSON text, unquoted too where it may be a number or boolean, and for the nested first keys', () => {
    expect(hint('user.id', ['u-1']).params).toEqual({ hd: '{"v0":"u-1"}', ht: ['user'] });
    expect(hint('n', ['500', 'true', '-1.5e-7', 'x']).params).toEqual({ hd: '{"v0":"500","v1":"true","v2":"-1.5e-7","v3":"x"}', ht: ['500', 'true', '-1.5e-7'] });
    expect(hint('a.b.c', ['x']).params.ht).toEqual(['a.b', 'a']);
  });

  it('binds keys and values, and leaves alone what it cannot say', () => {
    expect(hint("k'.x", ["'); DROP TABLE spans; --"]).sql).not.toContain('DROP');
    expect(hint('a', []).sql).toBeNull();
    expect(hint('a', ['\uD800']).sql).toBeNull();
    expect(hint('a', ['\u{1F600}']).sql).not.toBeNull();
  });

  it('only equality on attributes carries it, beside the predicate', () => {
    const compile = (op: 'equals' | 'not_equals' | 'contains', column: 'attributes' | 'resource_attributes' | 'metadata') =>
      compileJsonFilters([{ key: 'a', op, value: 'x', include_missing: false }], column, {}, 'p_')[0];
    expect(compile('equals', 'attributes')).toMatch(/^\(indexHint\(.+ AND multiIf\(.+ = \{p_v0:String\}\)$/);
    for (const sql of [compile('not_equals', 'attributes'), compile('contains', 'attributes'), compile('equals', 'resource_attributes'), compile('equals', 'metadata')]) {
      expect(sql).not.toContain('indexHint');
    }
  });
});
