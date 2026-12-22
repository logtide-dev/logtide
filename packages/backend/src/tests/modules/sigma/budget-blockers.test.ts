/**
 * What the review of the first matching limits found: real detections of 1.9.3
 * given up on, and one rule still able to hold the worker. Time ceilings are
 * generous; the point is the answer and whether giving up is said.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'fs';

const rows = vi.hoisted(() => ({ byOrg: new Map<string, any[]>(), org: '' }));
vi.mock('../../../database/connection.js', () => {
  const chain = (table: string): any => {
    const query: any = {
      selectAll: () => query,
      select: () => query,
      where: (column: string, _op: string, value: string) => {
        if (table === 'sigma_rules' && column === 'organization_id') rows.org = value;
        return query;
      },
      execute: async () => (table === 'sigma_rules' ? (rows.byOrg.get(rows.org) ?? []) : []),
    };
    return query;
  };
  return { db: { selectFrom: chain } };
});
vi.mock('../../../modules/sigma/logsource/mapping-service.js', () => ({ loadLogsourceResolver: async () => null }));

import { SigmaDetectionEngine, organizationLimit, type RuleErrorSummary } from '../../../modules/sigma/detection-engine.js';
import { SigmaParser } from '../../../modules/sigma/parser.js';
import { resetRegexGuard } from '../../../modules/sigma/regex-guard.js';
import { planRuleUpgrade, withoutCount } from '../../../modules/sigma/rule-upgrade.js';
import { canRun } from '../../../modules/sigma/support-state.js';

function run(detection: Record<string, unknown>, metadata: Record<string, unknown>, message = 'm') {
  const errors: string[] = [];
  const started = performance.now();
  const match = SigmaDetectionEngine.matchRule(
    { id: 'r', title: 't', level: 'high', status: 'stable', logsource: {}, detection } as any,
    { service: 's', level: 'info', message, metadata },
    undefined,
    (_id, m) => errors.push(m)
  );
  return { matched: match !== null, errors, note: match?.matchedFields?.['logtide.note'], ms: performance.now() - started };
}

const addresses = (n: number) => Array.from({ length: n }, (_, i) => `10.${i >> 8}.${i & 255}.77`);
const fields = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`field${i}`, `value ${i}`]));
const AGENTS = [...Array.from({ length: 1000 }, (_, i) => `agent-${i}-z`), 'evil-tool'];
const PADDING = 'x'.repeat(600_000);
/** Long enough that a thousand values cannot be searched in it in time on a fast server either. */
const HUGE = 'x'.repeat(4_000_000);
const npm = (n: number) => Array.from({ length: n }, (_, i) => `zz${i}`);

describe('detections 1.9.3 found are found', () => {
  it.each([
    [4000, 150],
    [4000, 260],
    [2000, 510],
  ])('%i keywords on a log of %i fields', (keywords, count) => {
    const values = addresses(keywords);
    const result = run({ kw: values, condition: 'kw' }, { ...fields(count), src: `x ${values[keywords - 1]} y` });
    expect(result).toMatchObject({ matched: true, errors: [] });
  });

  it.each([
    ['contains', { s: { 'ua|contains': AGENTS }, condition: 's' }],
    ['1 of, the first holding', { sel_a: { x: 'evil' }, sel_b: { 'ua|contains': AGENTS }, condition: '1 of sel_*' }],
    ['and not', { sel: { x: 'evil' }, filter: { 'ua|contains': ['nothing'] }, condition: 'sel and not filter' }],
  ])('a thousand values against 600 KB of text (%s)', (_name, detection) => {
    const result = run(detection, { x: 'evil', ua: `evil-tool${PADDING}` });
    expect(result).toMatchObject({ matched: true, errors: [] });
  });

  it.each(['lnx', 'win'])('the %s npm package rule on a 470 KB command line', (os) => {
    const name = `proc_creation_${os}_mal_shai_hulud_malicious_npm_package_installation`;
    const rule = SigmaParser.parse(
      readFileSync(new URL(`../../fixtures/sigmahq/rules/${name}.yml`, import.meta.url), 'utf8')
    ).rule!;
    const last = (rule.detection.selection_packages as any)['CommandLine|contains'].at(-1);
    const image = os === 'lnx' ? '/usr/bin/node' : 'C:\\node.exe';
    const result = run(rule.detection, {
      Image: image,
      CommandLine: `npm install ${last} `.padEnd(470 * 1024, '\u0001'),
    });
    expect(result).toMatchObject({ matched: true, errors: [] });
  });

  it('an exact value far down a list', () => {
    expect(run({ s: { a: 'evil' }, condition: 's' }, { a: [...Array(10_000).fill('ok'), 'evil'] })).toMatchObject({
      matched: true,
      errors: [],
    });
  });

  it('text and number keywords with a count keep running', () => {
    const detection = { kw: ['failed login', 403], timeframe: '5m', condition: 'kw | count() > 10' };
    const plan = planRuleUpgrade({
      id: 'r',
      sigma_id: 'mine',
      logsource: {},
      detection,
      conversion_status: 'success',
      support_version: null,
    });
    expect(plan.ignoresCount).toBe(true);
    expect(canRun(plan.support)).toBe(true);
    expect(run(withoutCount(plan.detection), {}, 'failed login').matched).toBe(true);
  });
});

describe('giving up', () => {
  const costly = { 'ua|contains': npm(19_000) };

  it('keeps the detection when a "not" filter cannot be checked, and says so', () => {
    const result = run(
      { sel: { x: 'evil' }, filter: costly, condition: 'sel and not filter' },
      { x: 'evil', ua: HUGE }
    );
    expect(result.matched).toBe(true);
    expect(result.note).toContain('filter could not be checked');
    expect(result.errors).toHaveLength(1);
    expect(result.ms).toBeLessThan(3000);
  });

  it('takes a later "or" that holds, whatever could not be run before it', () => {
    for (const condition of ['big or cheap', '1 of *']) {
      const result = run({ big: costly, cheap: { x: 'evil' }, condition }, { x: 'evil', ua: HUGE });
      expect(result.matched).toBe(true);
    }
  });

  it('needs no costly selection when another "and" part already fails', () => {
    const result = run({ cheap: { x: 'no' }, big: costly, condition: 'cheap and big' }, { x: 'evil', ua: HUGE });
    expect(result).toMatchObject({ matched: false, errors: [] });
  });
});

describe('regular expressions share one deadline', () => {
  beforeEach(() => resetRegexGuard());

  it('over a long list', () => {
    const result = run({ s: { 'a|re': '^(a|aa)+$' }, condition: 's' }, { a: Array(10_000).fill(`${'a'.repeat(26)}b`) });
    expect(result.matched).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.ms).toBeLessThan(3000);
  });

  it('over many slow expressions on one short value', () => {
    const many = Array.from({ length: 200 }, (_, i) => `^(a|aa)+$|z${i}`);
    const result = run({ s: { 'a|re': many }, condition: 's' }, { a: `${'a'.repeat(60)}b` });
    expect(result.matched).toBe(false);
    expect(result.errors).toHaveLength(1);
    expect(result.ms).toBeLessThan(3000);
  });
});

describe('one organization cannot keep the worker', () => {
  const stored = (id: string, detection: unknown) => ({
    id,
    title: id,
    logsource: {},
    detection,
    conversion_status: 'success',
    support_version: 1,
    state: 'production',
  });
  const limit = { ...organizationLimit };

  beforeEach(() => {
    organizationLimit.costlyMs = 500;
    rows.byOrg.set(
      'greedy',
      [
        ...Array.from({ length: 8 }, (_, i) => stored(`slow${i}`, { s: { 'ua|contains': npm(19_000 + i) }, condition: 's' })),
        stored('cheap', { s: { x: '1' }, condition: 's' }),
      ]
    );
    rows.byOrg.set('other', [stored('other', { s: { x: '1' }, condition: 's' })]);
  });

  afterEach(() => Object.assign(organizationLimit, limit));

  it('holds back its costly rules after their share, never the cheap ones', async () => {
    const log = { message: 'm', metadata: { x: '1', ua: HUGE } };
    const errors = new Map<string, RuleErrorSummary>();
    const started = performance.now();
    const results = await SigmaDetectionEngine.evaluateBatch(Array(20).fill(log), 'greedy', undefined, errors);
    // each costly rule gets one try after the share is used, then none
    expect(performance.now() - started).toBeLessThan(8000);
    expect([...results.values()].every((r) => r.matchedRules.some((m) => m.sigmaRuleId === 'cheap'))).toBe(true);
    expect(errors.get('slow0')!.count).toBe(20);
    expect([...errors.values()].some((e) => e.count === 20)).toBe(true);

    const again = performance.now();
    await SigmaDetectionEngine.evaluateBatch(Array(20).fill(log), 'greedy', undefined, errors);
    expect(performance.now() - again).toBeLessThan(1000);

    const other = await SigmaDetectionEngine.evaluateBatch([log], 'other');
    expect(other.get(0)!.matched).toBe(true);
  }, 60_000);
});
