import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';

vi.mock('../../../database/connection.js', () => ({ db: {} }));

import { SigmaDetectionEngine } from '../../../modules/sigma/detection-engine.js';
import { DETECTION_PACKS } from '../../../modules/detection-packs/pack-definitions.js';

/**
 * The outcome of every pack rule on a fixed set of logs, recorded with the
 * 1.9.3 engine. A change here means a rule started or stopped firing.
 */
const cases: Array<{ log: any; matches: string[] }> = JSON.parse(
  readFileSync(new URL('./fixtures/pack-outcomes.json', import.meta.url), 'utf8')
);

const rules = DETECTION_PACKS.flatMap((p) =>
  p.rules.map((r) => ({
    id: `${p.id}/${r.id}`,
    title: r.name,
    level: r.level,
    status: r.status,
    logsource: r.logsource,
    detection: r.detection,
  }))
);

describe('detection pack outcomes', () => {
  it('covers every pack rule', () => {
    const fired = new Set(cases.flatMap((c) => c.matches));
    expect(rules.map((r) => r.id).filter((id) => !fired.has(id))).toEqual([]);
  });

  it('did not change for any rule on any recorded log', () => {
    const changed = cases.flatMap(({ log, matches }) => {
      const now = rules.filter((r) => SigmaDetectionEngine.matchRule(r as any, log)).map((r) => r.id);
      return JSON.stringify(now) === JSON.stringify(matches) ? [] : [{ log, before: matches, now }];
    });
    expect(changed).toEqual([]);
  });
});
