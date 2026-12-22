import { describe, it, expect, vi } from 'vitest';
import { readFileSync, readdirSync } from 'fs';

vi.mock('../../../database/connection.js', () => ({ db: {} }));

import { SigmaDetectionEngine } from '../../../modules/sigma/detection-engine.js';
import { SigmaParser } from '../../../modules/sigma/parser.js';
import { checkRuleSupport } from '../../../modules/sigma/support-check.js';
import { SIGMAHQ_CASES, type SampleEvent } from '../../fixtures/sigmahq/cases.js';

const dir = new URL('../../fixtures/sigmahq/rules/', import.meta.url);
const files = readdirSync(dir).filter((f) => f.endsWith('.yml'));

function load(name: string) {
  const parsed = SigmaParser.parse(readFileSync(new URL(`${name}.yml`, dir), 'utf8'));
  if (!parsed.rule) throw new Error(parsed.errors.join(', '));
  return parsed.rule;
}

function toLog(logsource: Record<string, any>, event: SampleEvent) {
  const { message, ...fields } = event;
  return {
    service: logsource.service ?? 'app',
    level: 'info',
    message: (message as string | undefined) ?? 'event',
    metadata: {
      ...(logsource.product ? { product: logsource.product } : {}),
      ...(logsource.category ? { category: logsource.category } : {}),
      ...fields,
    },
  };
}

describe('SigmaHQ rules', () => {
  it('has sample logs for at least 40 rules and every rule file', () => {
    expect(files.length).toBeGreaterThanOrEqual(40);
    expect(files.map((f) => f.replace(/\.yml$/, '')).sort()).toEqual(Object.keys(SIGMAHQ_CASES).sort());
  });

  describe.each(Object.entries(SIGMAHQ_CASES))('%s', (name, sample) => {
    const rule = load(name);
    const errors: string[] = [];
    const run = (event: SampleEvent) =>
      SigmaDetectionEngine.matchRule(rule, toLog(rule.logsource, event), undefined, (_id, m) => errors.push(m)) !== null;

    it('is reported as supported', () => {
      expect(checkRuleSupport(rule)).toEqual({ supported: true, problems: [] });
    });

    it('matches what it must and nothing else', () => {
      expect(sample.match.filter((e) => !run(e))).toEqual([]);
      expect(sample.noMatch.filter((e) => run(e))).toEqual([]);
      expect(errors).toEqual([]);
    });
  });
});
