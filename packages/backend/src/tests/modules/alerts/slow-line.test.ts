import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { Selectable } from 'kysely';
import { QueryTimeoutError } from '@logtide/reservoir';
import type { AlertRulesTable } from '../../../database/types.js';
import { LogAlertPass, type PassStore } from '../../../modules/alerts/log-pass.js';
import { lastRoundsOf } from '../../../modules/alerts/slow-rounds.js';

type Rule = Selectable<AlertRulesTable>;

const T0 = Date.parse('2026-12-20T10:00:00.000Z');
const SECOND = 1000;

function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  return { open, opened };
}

beforeEach(() => void vi.spyOn(console, 'error').mockImplementation(() => {}));
afterEach(() => void vi.restoreAllMocks());

describe('the line of slow rules and the lanes', () => {
  it('a rule a lane got to first still has its next try in line in the same pass', async () => {
    let now = T0;
    const rows = new Map<string, Rule>();
    const add = (id: string, organization: string, o: Partial<Rule>) =>
      rows.set(id, {
        id, organization_id: organization, enabled: true, alert_type: 'threshold', time_window: 1, state: 'ok', metadata: null,
        last_error: null, last_error_at: null, consecutive_timeouts: 0, updated_at: new Date(T0), last_evaluated_at: new Date(T0 - 60 * SECOND), ...o,
      } as unknown as Rule);
    const timedOut = (failingSince: number): Partial<Rule> => ({
      last_error: 'x', last_error_at: new Date(T0 - 10 * SECOND), consecutive_timeouts: 1, last_evaluated_at: new Date(T0 - 300 * SECOND),
      metadata: { checks: { failingSince: new Date(failingSince).toISOString() } },
    });
    // Three that an outage hit, a healthy one before one of them in its lane, and one that has been slow for hours.
    add('healthy', 'A', {});
    for (const [id, organization] of [['a', 'A'], ['b', 'B'], ['c', 'C']]) add(id, organization, timedOut(T0 - 10 * SECOND));
    add('slow', 'S', timedOut(T0 - 36_000 * SECOND));

    const write = (id: string, set: Partial<Rule>) => void rows.set(id, { ...rows.get(id)!, ...set });
    const all = () => [...rows.values()];
    const chosen = gate();
    const inLane = gate();
    const slowTried = gate();
    const endOfA = gate();
    const endOfSlow = gate();
    const inLine: string[] = [];
    const store = {
      exclusive: (work) => work(),
      rules: async () => all(),
      slowRules: async () => ({ rules: all().filter((r) => r.consecutive_timeouts > 0), lastRounds: lastRoundsOf(all()) }),
      rule: async (listed) => rows.get(listed.id),
      startTry: async (listed, round) => {
        inLine.push(listed.id);
        if (listed.id === 'a' && inLine.length === 1) {
          chosen.open();
          await inLane.opened;
        }
        write(listed.id, { metadata: { ...rows.get(listed.id)!.metadata, slowRound: round } });
        return rows.get(listed.id);
      },
      projectsOf: async () => new Map(),
      failed: async (rule, _err, at) => write(rule.id, { last_error_at: at, consecutive_timeouts: rule.consecutive_timeouts + 1 }),
      worked: async (rule, at) => write(rule.id, { last_error: null, last_error_at: null, consecutive_timeouts: 0, last_evaluated_at: at }),
      gap: async () => {},
      evaluated: async () => {},
      checks: async (_organization, change) => change([]).result,
    } as Partial<PassStore> as PassStore;
    const pass = new LogAlertPass(store, 4, () => new Date(now));

    // The storage answers again: whoever failed since is tried by its lane too.
    await pass.run({
      evaluate: async (_rule, _projects, _at, worked) => {
        await new Promise((resolve) => setImmediate(resolve));
        worked();
        return [];
      },
    });
    expect(inLine).toEqual([]);

    now += 60 * SECOND;
    let triesOfA = 0;
    const going = pass.run({
      evaluate: async (rule) => {
        if (rule.id === 'healthy') await chosen.opened;
        if (rule.id === 'a' && ++triesOfA === 1) {
          inLane.open();
          await endOfA.opened;
          throw new QueryTimeoutError(30_000);
        }
        if (rule.id === 'slow' && inLine.filter((id) => id === 'slow').length === 1) {
          slowTried.open();
          await endOfSlow.opened;
        }
        return [];
      },
    });
    // The line chose `a` while its lane began with it, and goes on with the slow one.
    await slowTried.opened;
    expect([inLine, triesOfA]).toEqual([['a', 'slow'], 1]);
    endOfA.open();
    await vi.waitFor(() => expect(rows.get('a')!.consecutive_timeouts).toBe(2));
    // The pause of a rule with a window of a minute is over before the pass is.
    now += 40 * SECOND;
    endOfSlow.open();
    await going;
    expect(inLine).toEqual(['a', 'slow', 'a']);
    expect(triesOfA).toBe(2);
  });
});
