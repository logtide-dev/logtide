import { describe, it, expect } from 'vitest';
import { bindJsonKey, compileJsonFilters, scalarTextExpr, type JsonColumn } from './json-path.js';
import type { MetadataFilter } from '../../core/types.js';

function mf(o: Omit<MetadataFilter, 'include_missing'> & { include_missing?: boolean }): MetadataFilter {
  return { include_missing: false, ...o } as MetadataFilter;
}

const scalar = (jsonb: string): string =>
  `CASE WHEN jsonb_typeof(${jsonb}) IN ('string', 'number', 'boolean') THEN (${jsonb}) #>> '{}' END`;

/** S5 text of a plain key bound at $1. */
const SIMPLE_TEXT = scalar('metadata->$1');
/** The resolved jsonb of a two-segment key bound at $1: the literal key, then the nested path. */
const DOTTED_VALUE = 'COALESCE(metadata -> ($1::text[])[1], metadata -> ($1::text[])[2] -> ($1::text[])[3])';
const DOTTED_TEXT = scalar(DOTTED_VALUE);
const DOTTED_EXISTS = `(${DOTTED_VALUE}) IS NOT NULL`;

describe('compileJsonFilters', () => {
  it('a simple key compares the scalar text of its value', () => {
    expect(compileJsonFilters([mf({ key: 'env', op: 'equals', value: 'prod' })], 'metadata', 1)).toEqual({
      conditions: [`(${SIMPLE_TEXT} = $2)`],
      values: ['env', 'prod'],
      nextIdx: 3,
    });
  });

  it('simple keys: every operator shape', () => {
    const shapes: [MetadataFilter, string][] = [
      [mf({ key: 'env', op: 'not_equals', value: 'dev', include_missing: true }), `(${SIMPLE_TEXT} IS DISTINCT FROM $2)`],
      [mf({ key: 'env', op: 'not_equals', value: 'dev' }), `(metadata ? $1 AND ${SIMPLE_TEXT} IS DISTINCT FROM $2)`],
      [mf({ key: 'env', op: 'in', values: ['a', 'b'] }), `(${SIMPLE_TEXT} = ANY($2))`],
      [mf({ key: 'env', op: 'not_in', values: ['a'], include_missing: true }), `(${SIMPLE_TEXT} IS NULL OR ${SIMPLE_TEXT} <> ALL($2))`],
      [mf({ key: 'env', op: 'not_in', values: ['a'] }), `(metadata ? $1 AND (${SIMPLE_TEXT} IS NULL OR ${SIMPLE_TEXT} <> ALL($2)))`],
      [mf({ key: 'env', op: 'exists' }), '(metadata ? $1)'],
      [mf({ key: 'env', op: 'not_exists', include_missing: true }), '(metadata IS NULL OR NOT (metadata ? $1))'],
      [mf({ key: 'env', op: 'contains', value: 'x' }), `(${SIMPLE_TEXT} ILIKE $2)`],
    ];
    for (const [filter, sql] of shapes) {
      expect(compileJsonFilters([filter], 'metadata', 1).conditions, filter.op).toEqual([sql]);
    }
  });

  it('objects and arrays have no text, so value operators never see their JSON text', () => {
    // The `->>` text of an array is its JSON (`["prod", "eu"]`), which `contains prod` would match.
    for (const op of ['equals', 'in', 'contains'] as const) {
      const filter = op === 'in' ? mf({ key: 'tags', op, values: ['prod'] }) : mf({ key: 'tags', op, value: 'prod' });
      const [sql] = compileJsonFilters([filter], 'metadata', 1).conditions;
      expect(sql, op).toContain("jsonb_typeof(metadata->$1) IN ('string', 'number', 'boolean')");
      expect(sql, op).not.toContain('->>');
    }
  });

  it('dotted key prefers the literal key then the nested path', () => {
    const r = compileJsonFilters([mf({ key: 'http.status', op: 'equals', value: '200' })], 'metadata', 1);
    expect(r.conditions).toEqual([`(${DOTTED_TEXT} = $2)`]);
    expect(r.values).toEqual([['http.status', 'http', 'status'], '200']);
    expect(r.nextIdx).toBe(3);
  });

  it('dotted exists checks every candidate', () => {
    expect(compileJsonFilters([mf({ key: 'user.id', op: 'exists' })], 'metadata', 1).conditions).toEqual([`(${DOTTED_EXISTS})`]);
    expect(compileJsonFilters([mf({ key: 'user.id', op: 'not_exists', include_missing: true })], 'metadata', 1).conditions).toEqual([
      `(metadata IS NULL OR NOT (${DOTTED_EXISTS}))`,
    ]);
  });

  it('not_exists matches a record whose JSON column is NULL', () => {
    // `col ? key` is NULL on a NULL column; logs and spans without metadata or attributes store NULL.
    for (const key of ['env', 'user.id']) {
      const [sql] = compileJsonFilters([mf({ key, op: 'not_exists', include_missing: true })], 'attributes', 1).conditions;
      expect(sql.startsWith('(attributes IS NULL OR NOT ')).toBe(true);
    }
  });

  it('negated dotted clauses match when the key does not resolve', () => {
    // The text expression is NULL when the key does not resolve.
    expect(compileJsonFilters([mf({ key: 'user.id', op: 'not_equals', value: '42', include_missing: true })], 'metadata', 1).conditions).toEqual([
      `(${DOTTED_TEXT} IS DISTINCT FROM $2)`,
    ]);
    expect(compileJsonFilters([mf({ key: 'user.id', op: 'not_in', values: ['42'], include_missing: true })], 'metadata', 1).conditions).toEqual([
      `(${DOTTED_TEXT} IS NULL OR ${DOTTED_TEXT} <> ALL($2))`,
    ]);
  });

  it('include_missing false requires the key to resolve, whatever its value', () => {
    // A null, object or array value resolves and has no text, so it differs from the value.
    expect(compileJsonFilters([mf({ key: 'user.id', op: 'not_equals', value: '42' })], 'metadata', 1).conditions).toEqual([
      `(${DOTTED_EXISTS} AND ${DOTTED_TEXT} IS DISTINCT FROM $2)`,
    ]);
    expect(compileJsonFilters([mf({ key: 'user.id', op: 'not_in', values: ['42'] })], 'metadata', 1).conditions).toEqual([
      `(${DOTTED_EXISTS} AND (${DOTTED_TEXT} IS NULL OR ${DOTTED_TEXT} <> ALL($2)))`,
    ]);
  });

  it('dotted in and contains use the resolved text', () => {
    const r = compileJsonFilters(
      [mf({ key: 'user.id', op: 'in', values: ['42', '43'] }), mf({ key: 'user.name', op: 'contains', value: '50%' })],
      'metadata',
      1,
    );
    expect(r.conditions).toEqual([
      `(${DOTTED_TEXT} = ANY($2))`,
      `(${scalar('COALESCE(metadata -> ($3::text[])[1], metadata -> ($3::text[])[2] -> ($3::text[])[3])')} ILIKE $4)`,
    ]);
    expect(r.values).toEqual([['user.id', 'user', 'id'], ['42', '43'], ['user.name', 'user', 'name'], '%50\\%%']);
  });

  it('binds keys and values, never inlines them', () => {
    const r = compileJsonFilters([mf({ key: "a'.b", op: 'equals', value: "x'; DROP TABLE logs; --" })], 'metadata', 1);
    expect(r.conditions[0]).not.toContain('DROP');
    expect(r.conditions[0]).not.toContain("a'");
  });

  describe('equality on span attribute columns', () => {
    const compile = (filter: MetadataFilter, column: JsonColumn = 'attributes') => compileJsonFilters([filter], column, 1);

    it('a plain key is containment alone', () => {
      expect(compile(mf({ key: 'env', op: 'equals', value: 'prod' }))).toEqual({
        conditions: ['(attributes @> ANY($1::jsonb[]))'],
        values: [['{"env":"prod"}']],
        nextIdx: 2,
      });
    });

    it('a dotted key tries its nested forms behind a look at their first keys, then the resolved text', () => {
      for (const column of ['attributes', 'resource_attributes', 's.attributes', 's.resource_attributes'] as JsonColumn[]) {
        const r = compile(mf({ key: 'http.route', op: 'equals', value: '/x' }), column);
        expect(r.conditions).toEqual([
          `((${column} @> ANY($1::jsonb[])) OR (${column} ?| $2::text[] AND ${column} @> ANY($3::jsonb[])` +
            ` AND ${scalar(`COALESCE(${column} -> ($4::text[])[1], ${column} -> ($4::text[])[2] -> ($4::text[])[3])`)} = ANY($5::text[])))`,
        ]);
        expect(r.values).toEqual([['{"http.route":"/x"}'], ['http'], ['{"http":{"route":"/x"}}'], ['http.route', 'http', 'route'], ['/x']]);
      }
    });

    it('numbers and booleans are looked up in both forms, numbers compare their text too (1.50 is not 1.5)', () => {
      const n = compile(mf({ key: 'n', op: 'equals', value: '1.5' }));
      expect(n.conditions).toEqual(['(attributes @> ANY($1::jsonb[]) AND attributes ->> $2::text = ANY($3::text[]))']);
      expect(n.values).toEqual([['{"n":"1.5"}', '{"n":1.5}'], 'n', ['1.5']]);
      expect(compile(mf({ key: 'b', op: 'equals', value: 'true' })).values).toEqual([['{"b":"true"}', '{"b":true}']]);
      for (const value of ['007', '1e3', '+1', '.5', '5.', 'NaN', '', ' 1', '0x10']) {
        expect(compile(mf({ key: 'n', op: 'equals', value })).values, value).toEqual([[JSON.stringify({ n: value })]]);
      }
      // Beyond the precision of a JavaScript number the digits stay as typed.
      expect(compile(mf({ key: 'n', op: 'equals', value: '12345678901234567890' })).values[0]).toContain('{"n":12345678901234567890}');
    });

    it('in looks every value up', () => {
      expect(compile(mf({ key: 'env', op: 'in', values: ['a', 'b'] })).values).toEqual([['{"env":"a"}', '{"env":"b"}']]);
    });

    it('keys and values are JSON escaped and bound', () => {
      const r = compile(mf({ key: `a'"\\`, op: 'equals', value: `x"}'; DROP TABLE spans; --` }));
      expect(r.conditions[0]).not.toContain('DROP');
      expect(JSON.parse((r.values[0] as string[])[0])).toEqual({ [`a'"\\`]: `x"}'; DROP TABLE spans; --` });
    });

    it('what jsonb cannot hold, huge numbers, long lists and very deep keys keep the text comparison', () => {
      const text = (f: MetadataFilter) => {
        const [sql] = compile(f).conditions;
        expect(sql).not.toContain('@>');
        expect(sql).toContain('jsonb_typeof');
      };
      text(mf({ key: 'a', op: 'equals', value: 'x\0y' }));
      text(mf({ key: 'a\0', op: 'equals', value: 'x' }));
      text(mf({ key: 'a', op: 'equals', value: 'x\uD800' }));
      text(mf({ key: 'a', op: 'equals', value: '\uDC00x' }));
      text(mf({ key: 'a', op: 'equals', value: '9'.repeat(1001) }));
      text(mf({ key: 'a', op: 'in', values: Array.from({ length: 201 }, (_, i) => `v${i}`) }));
      text(mf({ key: 'a', op: 'in', values: [] }));
      text(mf({ key: 'a.'.repeat(100), op: 'equals', value: 'x' }));
      expect(compile(mf({ key: 'a', op: 'equals', value: '\u{1F600}' })).conditions[0]).toContain('@>');
    });

    it('other operators and logs metadata stay on the text', () => {
      for (const f of [mf({ key: 'a', op: 'not_equals', value: 'x' }), mf({ key: 'a', op: 'not_in', values: ['x'] }), mf({ key: 'a', op: 'contains', value: 'x' })]) {
        expect(compile(f).conditions[0]).not.toContain('@>');
      }
      expect(compile(mf({ key: 'a', op: 'equals', value: 'x' }), 'metadata').conditions[0]).not.toContain('@>');
    });
  });

  it('rejects an unknown column', () => {
    expect(() => compileJsonFilters([], 'metadata; DROP TABLE logs' as JsonColumn, 1)).toThrow('Unsupported JSON column');
    expect(() => bindJsonKey('message' as JsonColumn, 'a', 1)).toThrow('Unsupported JSON column');
  });

  it('empty filter lists add nothing', () => {
    expect(compileJsonFilters([], 'metadata', 5)).toEqual({ conditions: [], values: [], nextIdx: 5 });
  });
});

describe('json expressions', () => {
  it('text, value and exists expressions for simple and dotted keys', () => {
    expect(bindJsonKey('metadata', 'env', 1)).toEqual({
      key: { value: 'metadata->$1', text: SIMPLE_TEXT, exists: 'metadata ? $1' },
      values: ['env'],
      nextIdx: 2,
    });
    expect(bindJsonKey('metadata', 'http.status', 1)).toEqual({
      key: { value: DOTTED_VALUE, text: DOTTED_TEXT, exists: DOTTED_EXISTS },
      values: [['http.status', 'http', 'status']],
      nextIdx: 2,
    });
  });

  it('a dotted key tries every shared candidate in order, as object member chains', () => {
    const { key, values } = bindJsonKey('attributes', 'resource.service.name', 4);
    expect(values).toEqual([['resource.service.name', 'resource.service', 'name', 'resource', 'service.name', 'resource', 'service', 'name']]);
    expect(key.value).toBe(
      'COALESCE(attributes -> ($4::text[])[1], ' +
        'attributes -> ($4::text[])[2] -> ($4::text[])[3], ' +
        'attributes -> ($4::text[])[4] -> ($4::text[])[5], ' +
        'attributes -> ($4::text[])[6] -> ($4::text[])[7] -> ($4::text[])[8])',
    );
    // Text keys on `->` read object members only: arrays are never indexed.
    expect(key.value).not.toContain('#>');
  });

  it('scalar text keeps strings, numbers and booleans only', () => {
    expect(scalarTextExpr('metadata->$1')).toBe(
      "CASE WHEN jsonb_typeof(metadata->$1) IN ('string', 'number', 'boolean') THEN (metadata->$1) #>> '{}' END",
    );
  });
});
