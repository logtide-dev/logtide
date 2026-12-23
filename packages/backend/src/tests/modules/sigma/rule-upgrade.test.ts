import { describe, it, expect } from 'vitest';
import yaml from 'js-yaml';
import { planRuleUpgrade, resultChanges } from '../../../modules/sigma/rule-upgrade.js';
import { SigmaConditionEvaluator } from '../../../modules/sigma/condition-evaluator.js';
import { DETECTION_PACKS } from '../../../modules/detection-packs/pack-definitions.js';

const row = (detection: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  id: 'r',
  sigma_id: 'my-rule',
  sigmahq_path: null,
  logsource: { product: 'any' },
  detection,
  raw_yaml: null,
  conversion_status: 'success',
  ...extra,
});

describe('planRuleUpgrade', () => {
  it('leaves every detection pack rule as it was, with no quiet period', () => {
    const changed = DETECTION_PACKS.flatMap((p) =>
      p.rules
        .map((r) => ({
          id: `${p.id}/${r.id}`,
          plan: planRuleUpgrade(row(r.detection as any, { sigma_id: `pack-${p.id}-${r.id}`, logsource: r.logsource })),
        }))
        .filter(({ plan }) => plan.quiet)
    );
    expect(changed).toEqual([]);
  });

  it.each([
    ['maps in a list', { sel: [{ a: 'x' }], condition: 'sel' }],
    ['a null value', { sel: { a: null }, condition: 'sel' }],
    ['keywords', { sel: ['x'], condition: 'sel' }],
    ['capitals in a selection name', { Sel: { a: 'x' }, condition: 'Sel' }],
    ['a list of conditions', { sel: { a: 'x' }, condition: ['sel'] }],
    ['a wildcard, which now crosses lines', { sel: { a: 'x*' }, condition: 'sel' }],
    ['cidr', { sel: { 'a|cidr': '10.0.0.0/8' }, condition: 'sel' }],
    ['windash', { sel: { 'a|contains|windash': '-x' }, condition: 'sel' }],
  ])('keeps a rule with %s quiet', (_name, detection) => {
    expect(planRuleUpgrade(row(detection))).toMatchObject({ quiet: true, support: { supported: true } });
  });

  it.each([
    ['plain values', { sel: { a: 'x', 'b|contains': ['y'] }, condition: 'sel' }],
  ])('does not quiet %s', (_name, detection) => {
    expect(planRuleUpgrade(row(detection)).quiet).toBe(false);
    expect(resultChanges(detection)).toEqual([]);
  });

  it.each([
    ['wildcards inside contains', { sel: { 'a|contains': 'x*y' }, condition: 'sel' }],
    ['escapes', { sel: { a: 'x\\\\y' }, condition: 'sel' }],
  ])('quiets a SigmaHQ rule with %s, and not the translated copy of a custom one', (_name, detection) => {
    expect(planRuleUpgrade(row(detection, { sigmahq_path: 'rules/x.yml' })).quiet).toBe(true);
    expect(planRuleUpgrade(row(detection)).quiet).toBe(false);
  });

  it('counts a rule that the engine never ran as changed', () => {
    const plan = planRuleUpgrade(row({ sel: { a: 'x' }, condition: 'sel' }, { conversion_status: 'failed' }));
    expect(plan.quiet).toBe(true);
    expect(plan.changes).toEqual(['not evaluated before']);
  });

  it('writes the old behaviour of |re and |base64 into rules people wrote', () => {
    const raw = "detection:\n  sel:\n    - 'a|re': Evil\n    - b|re|i: x\n    - c|base64: secret\n    - d|contains: '|re:'\n  condition: sel\n";
    const plan = planRuleUpgrade(
      row(
        { sel: [{ 'a|re': 'Evil' }, { 'c|base64': 'secret' }], condition: 'sel' },
        { raw_yaml: raw }
      )
    );
    expect(plan.detection.sel).toEqual([{ 'a|re|i': 'Evil' }, { 'c|base64|contains': 'secret' }]);
    expect(plan.support.supported).toBe(true);
    expect((yaml.load(plan.rawYaml!) as { detection: unknown }).detection).toEqual(plan.detection);
    expect(SigmaConditionEvaluator.evaluateDetection(plan.detection, { a: 'evil' })).toBe(true);
  });

  it('follows the specification for SigmaHQ rules, with a quiet period', () => {
    const plan = planRuleUpgrade(
      row({ sel: { 'a|re': 'Evil' }, condition: 'sel' }, { sigmahq_path: 'rules/x.yml' })
    );
    expect(plan.detection.sel).toEqual({ 'a|re': 'Evil' });
    expect(plan.rawYaml).toBeNull();
    expect(plan.quiet).toBe(true);
  });

  it('reports why a rule is not supported', () => {
    const plan = planRuleUpgrade(row({ sel: { a: 'x' }, condition: 'sel | count() > 3' }, { support_version: 0 }));
    expect(plan.support.problems.map((p) => p.code)).toEqual(['aggregation']);
  });
});
