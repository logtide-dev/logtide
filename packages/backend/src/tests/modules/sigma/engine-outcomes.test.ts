/**
 * What the Sigma engine answers for every SigmaHQ fixture rule against every
 * sample event, not only the rule's own. The recorded file is the reference
 * for moving the engine around: do not regenerate it to make this test pass.
 */
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { loadRules } from '@logtide/sigma-engine';
import {
  checkRuleSupport,
  SigmaConditionEvaluator,
  SigmaParser,
  valueWarnings,
} from '@logtide/sigma-engine/internals';
import { SIGMAHQ_CASES } from '../../fixtures/sigmahq/cases.js';

interface Outcome {
  supported: boolean;
  problems: string[];
  warnings: string[];
  /** Positions in the list of all sample events. */
  matches: number[];
}

const rulesDir = new URL('../../fixtures/sigmahq/rules/', import.meta.url);
const recordedFile = new URL('./fixtures/engine-outcomes.json', import.meta.url);
const events = Object.values(SIGMAHQ_CASES).flatMap((c) => [...c.match, ...c.noMatch]);

function evaluateAll(issues: string[]): Record<string, Outcome> {
  const outcomes: Record<string, Outcome> = {};
  for (const file of readdirSync(rulesDir).filter((f) => f.endsWith('.yml')).sort()) {
    const { rule, errors } = SigmaParser.parse(readFileSync(new URL(file, rulesDir), 'utf8'));
    if (!rule) throw new Error(`${file}: ${errors.join(', ')}`);
    const support = checkRuleSupport(rule);
    outcomes[file.replace(/\.yml$/, '')] = {
      supported: support.supported,
      problems: support.problems.map((p) => p.code),
      warnings: valueWarnings(rule.detection),
      matches: events.flatMap((event, i) =>
        SigmaConditionEvaluator.evaluateDetection(rule.detection, event, false, issues) ? [i] : []
      ),
    };
  }
  return outcomes;
}

describe('Sigma engine outcomes', () => {
  it('evaluates every rule against every sample event as recorded', () => {
    expect(existsSync(recordedFile), 'the recorded outcomes are missing').toBe(true);
    const recorded = JSON.parse(readFileSync(recordedFile, 'utf8'));
    const issues: string[] = [];
    const outcomes = evaluateAll(issues);
    expect(issues).toEqual([]); // nothing skipped for time
    expect(Object.keys(outcomes).length).toBeGreaterThanOrEqual(40);
    expect(outcomes).toEqual(recorded);
  });

  it('gives the same answers through loadRules', () => {
    const recorded: Record<string, Outcome> = JSON.parse(readFileSync(recordedFile, 'utf8'));
    const names = Object.keys(recorded);
    const set = loadRules(names.map((name) => readFileSync(new URL(`${name}.yml`, rulesDir), 'utf8')));
    expect(set.problems).toEqual([]);
    const matches: Record<string, number[]> = Object.fromEntries(names.map((name) => [name, []]));
    events.forEach((event, i) => {
      const { matches: hits, undecided } = set.evaluate(event);
      expect(undecided).toEqual([]);
      for (const hit of hits) matches[names[set.rules.indexOf(hit.rule)]].push(i);
    });
    expect(matches).toEqual(Object.fromEntries(names.map((name) => [name, recorded[name].matches])));
  });
});
