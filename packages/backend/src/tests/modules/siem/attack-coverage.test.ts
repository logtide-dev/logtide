import { describe, it, expect } from 'vitest';
import { SIGMA_READINESS_STATES, type SigmaReadinessState } from '@logtide/shared';
import { computeCoverage, navigatorLayer, type CoverageRule } from '../../../modules/siem/attack/coverage.js';

let next = 0;
function rule(techniques: string[], over: Partial<CoverageRule> = {}): CoverageRule {
  return { id: `r${++next}`, state: 'production', supported: true, readiness: 'can_match', techniques, ...over };
}

function technique(result: ReturnType<typeof computeCoverage>, id: string) {
  const all = result.techniques.flatMap((t) => [t, ...t.subtechniques]);
  return all.find((t) => t.id === id)!;
}

const run = (rules: CoverageRule[], options: Partial<Parameters<typeof computeCoverage>[0]> = {}) =>
  computeCoverage({ rules, detections: [], ...options });

describe('state of one technique', () => {
  it('is covered only by a production rule that can match', () => {
    expect(technique(run([rule(['T1190'])]), 'T1190').state).toBe('covered');
  });

  it.each([
    ['test', 'can_match', 'test_only'],
    ['production', 'missing_fields', 'missing_fields'],
    ['production', 'no_logs', 'no_logs'],
    ['production', null, 'readiness_unknown'],
  ] as const)('is limited with a %s rule whose readiness is %s', (state, readiness, reason) => {
    const found = technique(run([rule(['T1190'], { state, readiness })]), 'T1190');
    expect(found.state).toBe('limited');
    expect(found.reasons).toContain(reason);
  });

  it('knows every readiness there is', () => {
    const expected: Record<SigmaReadinessState, [string, string[]]> = {
      can_match: ['covered', []],
      missing_fields: ['limited', ['missing_fields']],
      unknown: ['limited', ['readiness_unknown']],
      no_logs: ['limited', ['no_logs']],
      not_supported: ['not_covered', []],
    };
    for (const readiness of SIGMA_READINESS_STATES) {
      const found = technique(run([rule(['T1190'], { readiness })]), 'T1190');
      expect([found.state, found.reasons], readiness).toEqual(expected[readiness]);
    }
  });

  it('is available with rules in draft or off', () => {
    const result = run([rule(['T1190'], { state: 'draft' }), rule(['T1133'], { state: 'off' })]);
    expect(technique(result, 'T1190').state).toBe('available');
    expect(technique(result, 'T1133').state).toBe('available');
  });

  it('is not covered without rules or with unsupported ones only', () => {
    const result = run([
      rule(['T1190'], { supported: false }),
      rule(['T1133'], { readiness: 'not_supported' }),
    ]);
    expect(technique(result, 'T1190').state).toBe('not_covered');
    expect(technique(result, 'T1133').state).toBe('not_covered');
    expect(technique(result, 'T1078').state).toBe('not_covered');
  });

  it('is never covered by rules that cannot match, however many', () => {
    const rules = [
      rule(['T1190'], { readiness: 'no_logs' }),
      rule(['T1190'], { readiness: 'missing_fields' }),
      rule(['T1190'], { state: 'test' }),
      rule(['T1190'], { state: 'off' }),
    ];
    expect(technique(run(rules), 'T1190').state).toBe('limited');
  });

  it('takes the best of its rules', () => {
    const result = run([rule(['T1190'], { readiness: 'no_logs' }), rule(['T1190'])]);
    expect(technique(result, 'T1190')).toMatchObject({ state: 'covered', ruleCount: 2, reasons: [] });
  });
});

describe('exceptions', () => {
  it('is only limited when every production rule has all its matches excepted for good', () => {
    const found = technique(run([rule(['T1190'], { muted: true })]), 'T1190');
    expect(found).toMatchObject({ state: 'limited', reasons: ['excepted'] });
  });

  it('is covered when another rule is not excepted, and available when the muted one is off', () => {
    expect(technique(run([rule(['T1190'], { muted: true }), rule(['T1190'])]), 'T1190').state).toBe('covered');
    expect(technique(run([rule(['T1190'], { muted: true, state: 'off' })]), 'T1190').state).toBe('available');
  });
});

describe('techniques with sub-techniques', () => {
  it('is limited when only some sub-techniques are covered', () => {
    const result = run([rule(['T1110.001'])]);
    expect(technique(result, 'T1110.001').state).toBe('covered');
    expect(technique(result, 'T1110')).toMatchObject({ state: 'limited', ruleCount: 1 });
    expect(technique(result, 'T1110').reasons).toContain('some_subtechniques');
  });

  it('is covered when every sub-technique is, or by a rule of its own', () => {
    const subs = technique(run([]), 'T1110').subtechniques.map((s) => s.id);
    expect(technique(run(subs.map((id) => rule([id]))), 'T1110').state).toBe('covered');
    expect(technique(run([rule(['T1110'])]), 'T1110').state).toBe('covered');
  });

  it('does not cover a sub-technique with a rule of the parent', () => {
    expect(technique(run([rule(['T1110'])]), 'T1110.001').state).toBe('not_covered');
  });

  it('counts a rule tagged with both once', () => {
    expect(technique(run([rule(['T1110', 'T1110.001'])]), 'T1110').ruleCount).toBe(1);
  });
});

describe('identifiers', () => {
  it('reads a retired identifier as its replacement', () => {
    const result = run([rule(['T1562.001'])]);
    expect(technique(result, 'T1685')).toMatchObject({ state: 'covered', ruleCount: 1 });
  });

  it('counts a rule once when it names a technique in two ways', () => {
    expect(technique(run([rule(['T1562', 'T1685'])]), 'T1685').ruleCount).toBe(1);
  });

  it('lists identifiers it does not know, outside the matrix', () => {
    const result = run([rule(['T9999', 'nonsense'])]);
    expect(result.unknown).toEqual([{ id: 'T9999', ruleCount: 1, detections: 0 }]);
  });
});

describe('detections', () => {
  it('counts each detection once per technique, parents included', () => {
    const result = run([], {
      detections: [
        { techniques: ['T1110', 'T1110.001'], count: 3 },
        { techniques: ['T1110.003'], count: 2 },
        { techniques: ['T1562'], count: 1 },
      ],
    });
    expect(technique(result, 'T1110').detections).toBe(5);
    expect(technique(result, 'T1110.001').detections).toBe(3);
    expect(technique(result, 'T1685').detections).toBe(1);
  });

  it('does not make a technique covered', () => {
    const result = run([], { detections: [{ techniques: ['T1190'], count: 9 }] });
    expect(technique(result, 'T1190').state).toBe('not_covered');
  });
});

describe('scope and totals', () => {
  it('leaves out reconnaissance and resource development unless asked', () => {
    const without = run([rule(['T1595'])]);
    expect(technique(without, 'T1595')).toBeUndefined();
    const withPre = run([rule(['T1595'])], { includePreAttack: true });
    expect(technique(withPre, 'T1595').state).toBe('covered');
    expect(withPre.summary.total).toBe(227);
    expect(without.summary.total).toBeLessThan(227);
  });

  it('counts techniques, not sub-techniques, and the four states add up', () => {
    const result = run([rule(['T1190']), rule(['T1110.001']), rule(['T1133'], { state: 'off' })]);
    const { covered, limited, available, notCovered, total } = result.summary;
    expect([covered, limited, available]).toEqual([1, 1, 1]);
    expect(covered + limited + available + notCovered).toBe(total);
    expect(total).toBe(result.techniques.length);
  });

  it('keeps only the chosen platforms', () => {
    const result = run([], { platforms: ['Linux'] });
    expect(result.techniques.every((t) => t.platforms.includes('Linux'))).toBe(true);
    expect(result.summary.total).toBeLessThan(run([]).summary.total);
  });

  it('keeps pre-attack techniques when a platform is chosen and they are asked for', () => {
    const result = run([], { platforms: ['Linux'], includePreAttack: true });
    expect(technique(result, 'T1595')).toBeDefined();
  });
});

describe('Navigator layer', () => {
  it('lists what has rules or detections, with its state', () => {
    const layer = navigatorLayer(run([rule(['T1110.001'])]), {
      organization: 'Acme',
      from: '2026-11-22T00:00:00.000Z',
      to: '2026-12-22T00:00:00.000Z',
    });
    expect(layer.description).toContain('Detections from 2026-11-22 to 2026-12-22 (UTC).');
    expect(layer.metadata).toContainEqual({ name: 'Exported', value: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect(layer.domain).toBe('enterprise-attack');
    expect(layer.versions.attack).toBe('20');
    expect(layer.description).toContain('The MITRE Corporation');
    expect(layer.description).toContain('not that you are protected');
    const byId = new Map(layer.techniques.map((t) => [t.techniqueID, t]));
    expect(byId.get('T1110.001')).toMatchObject({ comment: expect.stringContaining('Covered') });
    expect(byId.get('T1110')).toMatchObject({ showSubtechniques: true });
    expect(byId.has('T1190')).toBe(false);
  });
});
