import { describe, it, expect, afterAll, beforeAll, vi } from 'vitest';
import type { Selectable } from 'kysely';
import { QueryTimeoutError } from '@logtide/reservoir';
import type { AlertRulesTable } from '../../../database/types.js';
import {
  afterDrop,
  afterFailure,
  afterStop,
  afterSuccess,
  checksOf,
  minuteIsOver,
  noneOpen,
  pauseIsOver,
  withChecks,
  type ToldRule,
} from '../../../modules/alerts/checks-state.js';
import { LogAlertPass, type PassStore } from '../../../modules/alerts/log-pass.js';
import { failureOf, QUERY_FAILURE_TEXTS } from '../../../modules/alerts/rule-health.js';
import { handOver, offerable, type NoticeRule, type NoticeStore } from '../../../modules/alerts/hand-over.js';
import type { AlertNotice } from '../../../modules/alerts/pending-notices.js';
import { lastRoundsOf, roundOf } from '../../../modules/alerts/slow-rounds.js';
import type { AlertChecksNotificationData, AlertEvaluationResult } from '../../../modules/alerts/types.js';
import { alertNotificationJobKey } from '../../../queue/jobs/alert-evaluation.js';

/*
 * The pass that ships, on a store in memory and a clock of its own, through random hours: slow
 * rules, outages of all or a part of the storage, errors, workers that start and die, clocks that
 * are moved, a queue that refuses or hangs, rules that fire and recover, are switched on and off,
 * edited and deleted. What
 * must always hold is checked all the time, and what must hold in the end after a quiet end.
 *
 * ALERT_SIM_RUNS=3000 runs more of them, ALERT_SIM_SEED=n one alone.
 */

type Rule = Selectable<AlertRulesTable>;

const RUNS = Number(process.env.ALERT_SIM_RUNS ?? 60);
const ONLY = process.env.ALERT_SIM_SEED ? Number(process.env.ALERT_SIM_SEED) : null;
const MINUTE = 60_000;
const T0 = Date.parse('2026-12-20T10:00:00.000Z');

// ---------------------------------------------------------------------------
// Time: timers fire in order as fast as the code runs
// ---------------------------------------------------------------------------

const RealDate = Date;
const realImmediate = setImmediate;
let clock = T0;
let timers: Array<{ at: number; id: number; run: () => void }> = [];
let timerId = 0;

class SimDate extends RealDate {
  constructor(...args: unknown[]) {
    if (args.length === 0) super(clock);
    else super(...(args as [number]));
  }
  static override now() {
    return clock;
  }
}

const later = (run: () => void, ms = 0) => {
  const timer = { at: clock + Math.max(0, ms), id: ++timerId, run };
  let i = timers.length;
  while (i > 0 && timers[i - 1].at > timer.at) i--;
  timers.splice(i, 0, timer);
  return timer.id;
};
const sleep = (ms: number) => new Promise<void>((resolve) => void later(resolve, ms));
/** Everything that can go on without time passing. */
const settle = () => new Promise<void>((resolve) => void realImmediate(resolve));

async function advanceTo(time: number) {
  await settle();
  while (timers.length > 0 && timers[0].at <= time) {
    const at = timers[0].at;
    clock = at;
    while (timers.length > 0 && timers[0].at <= at) timers.shift()!.run();
    await settle();
  }
  clock = time;
}

beforeAll(() => {
  vi.stubGlobal('Date', SimDate);
  vi.stubGlobal('setTimeout', later);
  vi.stubGlobal('clearTimeout', (id: number) => void (timers = timers.filter((t) => t.id !== id)));
  // No spies: they would keep every call of thousands of runs.
  vi.stubGlobal('performance', { now: () => clock - T0 });
  vi.stubGlobal('console', { ...console, error: () => {}, warn: () => {} });
});
afterAll(() => {
  vi.unstubAllGlobals();
});

// ---------------------------------------------------------------------------
// The world
// ---------------------------------------------------------------------------

function random(seed: number) {
  let a = seed * 2_654_435_761;
  const next = () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
  return {
    next,
    int: (from: number, to: number) => from + Math.floor(next() * (to - from + 1)),
    chance: (p: number) => next() < p,
    pick: <T>(list: T[]) => list[Math.floor(next() * list.length)],
  };
}

/** `heavy` ones work, and take almost as long as a slow one: a lane of many needs many minutes. */
type Kind = 'quick' | 'slow' | 'flaky' | 'heavy';
interface Span {
  from: number;
  to: number;
  organization?: string;
}
const inside = (spans: Span[], organization?: string) =>
  spans.some((s) => clock >= s.from && clock < s.to && (!s.organization || s.organization === organization));

/** A row of alert_pending_notices. */
interface Pending {
  key: string;
  rule: string;
  notice: AlertNotice;
  offerAfter: number;
}
const LEASE = 2 * MINUTE;

interface Worker {
  id: number;
  pass: LogAlertPass;
  alive: boolean;
  offset: number;
}

class World {
  readonly rng: ReturnType<typeof random>;
  readonly rows = new Map<string, Rule>();
  private created = 0;
  readonly kinds = new Map<string, Kind>();
  readonly workers: Worker[] = [];
  readonly violations: string[] = [];
  outages: Span[] = [];
  errors: Span[] = [];
  queueDown: Span[] = [];
  queueSlow: Span[] = [];
  /** Nobody takes messages off the queue: they come late, or are dropped as too old. */
  readersDown: Span[] = [];
  deaths = false;
  private queued: AlertChecksNotificationData[] = [];
  drops = 0;
  /** Rules people were not told about because the message was dropped: a younger "works again" may still reach them. */
  private readonly droppedFor = new Set<string>();
  calm = false;
  clockMoved = false;
  died = false;

  private lock: { worker: Worker; users: number } | null = null;
  private lastRound = new Map<string, number>();
  /** For each rule in line and due: how often each other rule was started since it waits. */
  private overtaken = new Map<string, { since: string; by: Map<string, number> }>();

  // What people see
  readonly accepted = new Set<string>();
  readonly told = new Map<string, number>();
  /** Organizations with an open incident. */
  readonly incidents = new Set<string>();
  private readonly wrongIncident = new Map<string, number>();
  private readonly untold = new Map<string, number>();
  private readonly checkedAt = new Map<string, number>();
  private readonly toldLast = new Map<string, number>();
  private readonly switchedAt = new Map<string, number>();
  /** By the clock of the world: the times in a message are those of its worker, whose clock can be minutes off. */
  private readonly decidedAt = new WeakMap<object, number>();
  private handingOver = 0;
  private healthyMinutes = 0;
  tries = 0;
  messages = 0;

  // Alerts. Their dice are their own.
  private readonly dice: ReturnType<typeof random>;
  private pending: Pending[] = [];
  /** Every notice that was decided, in order, and how often the queue took it. */
  readonly decided = new Map<string, { rule: string; at: number; taken: number; dropped: boolean }>();
  /** The last one of each rule the queue took for the first time. */
  private readonly lastTaken = new Map<string, number>();
  private histories = 0;
  /** Workers that died between the decision and the queue. */
  lostHandOvers = 0;

  /** Rules tried in line now, and for each organization that waits the time others had meanwhile. */
  private readonly trying = new Map<string, { organization: string; since: number }>();
  private waitingOrganizations = new Map<string, { worker: Worker; others: Map<string, number> }>();

  constructor(readonly seed: number, empty = false) {
    this.rng = random(seed);
    this.dice = random(seed + 1_000_003);
    if (empty) return;
    const organizations = this.rng.int(1, 5);
    const slowShare = this.rng.pick([0, 0.2, 0.5, 0.9]);
    for (let o = 0; o < organizations; o++) {
      for (let r = 0; r < this.rng.int(1, 5); r++) this.addRule(`o${o}`, this.rng.chance(slowShare) ? 'slow' : this.rng.chance(0.2) ? 'flaky' : 'quick');
    }
    if (this.rng.chance(0.1)) for (let r = 0; r < 80; r++) this.addRule('heavy', 'heavy');
  }

  fail(what: string) {
    if (this.violations.length < 5) this.violations.push(`minute ${((clock - T0) / MINUTE).toFixed(1)}: ${what}`);
  }

  addRule(organization: string, kind: Kind) {
    const id = `r${String(++this.created).padStart(2, '0')}`;
    this.kinds.set(id, kind);
    this.checkedAt.set(id, clock);
    this.rows.set(id, {
      id, organization_id: organization, project_id: `p-${organization}`, name: id, enabled: true, alert_type: 'threshold', time_window: 5,
      state: 'ok', snoozed_until: null, last_evaluated_at: null, last_error: null, last_error_at: null, consecutive_timeouts: 0,
      metadata: null, updated_at: new Date(), created_at: new Date(),
    } as unknown as Rule);
  }

  write(id: string, set: Partial<Rule>) {
    const row = this.rows.get(id);
    if (row) this.rows.set(id, { ...row, ...set });
  }

  enabled = () => [...this.rows.values()].filter((r) => r.enabled);

  // --- workers

  startWorker() {
    const worker = { id: this.workers.length, alive: true, offset: this.rng.int(-3_000, 3_000) } as Worker;
    /** A dead process does nothing any more: what it was doing never comes back. */
    const alive = <A extends unknown[], T>(work: (...args: A) => T) =>
      async (...args: A): Promise<Awaited<T>> => {
        if (!worker.alive) return this.never();
        await Promise.resolve();
        return await work(...args);
      };
    const store: PassStore = {
      exclusive: async (work) => {
        if (this.lock && this.lock.worker !== worker) return null;
        this.lock ??= { worker, users: 0 };
        const mine = this.lock;
        mine.users++;
        try {
          return await work();
        } finally {
          if (--mine.users === 0 && this.lock === mine) this.lock = null;
        }
      },
      rules: alive(() => this.enabled()),
      slowRules: alive(() => ({
        rules: this.enabled().filter((r) => r.consecutive_timeouts > 0),
        lastRounds: lastRoundsOf(this.enabled()),
      })),
      rule: alive((listed) => this.enabled().find((r) => r.id === listed.id)),
      startTry: alive((listed, round) => this.startTry(worker, listed, round)),
      projectsOf: alive((organizations) => new Map(organizations.map((id) => [id, [`p-${id}`]]))),
      failed: alive((rule, err, at, pause) => {
        const row = this.rows.get(rule.id);
        if (!row?.enabled || row.updated_at !== rule.updated_at) return;
        this.write(rule.id, afterFailure(row, at, failureOf(rule, err, QUERY_FAILURE_TEXTS, pause)));
      }),
      worked: alive((rule, at) => {
        const row = this.rows.get(rule.id);
        if (!row?.enabled || row.updated_at !== rule.updated_at) return;
        this.write(rule.id, afterSuccess(row, at));
        if (this.rows.get(rule.id)!.consecutive_timeouts !== 0) this.fail(`${rule.id} worked and is still in line`);
      }),
      gap: alive(() => {}),
      evaluated: alive((_organization, done) => {
        for (const { id, at } of done) this.write(id, { last_evaluated_at: at });
      }),
      checks: alive(((organization: string, change) => {
        const rules = this.enabled().filter((r) => r.organization_id === organization && r.metadata?.checks) as ToldRule[];
        const { result, writes } = change(rules);
        for (const [rule, checks] of writes) this.write(rule.id, { metadata: withChecks(this.rows.get(rule.id)!.metadata, checks) });
        if (result) this.decidedAt.set(result, clock);
        return result;
      }) as PassStore['checks']) as PassStore['checks'],
      notices: this.noticeStore(alive),
    };
    worker.pass = new LogAlertPass(store, this.rng.pick([2, 4]), () => new Date(clock + worker.offset));
    this.workers.push(worker);
    const tick = () => {
      if (!worker.alive) return;
      void worker.pass.run({ evaluate: alive((rule, _projects, _at, worked) => this.evaluate(worker, rule, worked)), deliver: alive((results) => this.deliver(worker, results)) }).catch(() => {});
      later(tick, MINUTE);
    };
    later(tick, this.rng.int(0, 59_000));
    return worker;
  }

  private readonly lost: Array<(reason: Error) => void> = [];
  private over = false;

  /** What a dead process was doing. It ends with the world, or the memory of thousands would fill up. */
  private never<T>(): Promise<T> {
    if (this.over) return Promise.reject(new Error('over'));
    return new Promise((_, reject) => void this.lost.push(reject));
  }

  end() {
    this.over = true;
    for (const worker of this.workers) worker.alive = false;
    for (const reject of this.lost) reject(new Error('over'));
  }

  killWorker(worker: Worker) {
    worker.alive = false;
    this.died = true;
    this.trying.clear();
    this.waitingOrganizations.clear();
    this.healthyMinutes = 0;
    // The server notices after a while that the connection with the lock is gone.
    const held = this.lock;
    if (held?.worker === worker) later(() => void (this.lock === held && (this.lock = null)), 60_000);
  }

  // --- alerts and their notices

  private noticeStore(alive: <A extends unknown[], T>(work: (...args: A) => T) => (...args: A) => Promise<Awaited<T>>): NoticeStore {
    const ofRule = (rule: NoticeRule) => this.pending.filter((row) => row.rule === rule.id);
    return {
      whileLive: (rule, offer) => offer(this.rows.get(rule.id)?.enabled === true),
      claim: alive((rule, mine, mayFire) => {
        if (!mayFire) this.dropFiring(rule.id);
        const rows = ofRule(rule).map((row) => ({ ...row, leased: row.offerAfter > clock, row }));
        const taken = offerable(rows, mine);
        for (const { row } of rows) {
          if (taken.some((t) => t.row === row)) row.offerAfter = clock + LEASE;
          else if (mine.includes(row.key)) row.offerAfter = clock;
        }
        return { take: taken.map((t) => t.notice), missing: mine.filter((key) => !rows.some((row) => row.key === key)) };
      }),
      accepted: alive((_rule, key) => void (this.pending = this.pending.filter((row) => row.key !== key))),
      release: alive((_rule, keys) => {
        for (const row of this.pending) if (keys.includes(row.key)) row.offerAfter = clock;
      }),
      leftBehind: alive(() => [...new Set(this.pending.filter((row) => row.offerAfter <= clock).map((row) => row.rule))].map((id) => this.rows.get(id)!)),
    };
  }

  private dropFiring(ruleId: string) {
    this.dropPending((row) => row.rule === ruleId && row.notice.kind !== 'resolved');
  }

  private dropPending(which: (row: Pending) => boolean) {
    for (const row of this.pending.filter(which)) this.decided.get(row.key)!.dropped = true;
    this.pending = this.pending.filter((row) => !which(row));
  }

  private save(notice: AlertNotice) {
    const key = alertNotificationJobKey(notice);
    if (this.decided.has(key)) return this.fail(`${key} decided twice`);
    this.decided.set(key, { rule: notice.rule_id, at: clock, taken: 0, dropped: false });
    this.pending.push({ key, rule: notice.rule_id, notice, offerAfter: clock + LEASE });
  }

  private noticeOf(rule: Rule, kind: 'triggered' | 'renotify' | 'resolved', since: Date): AlertNotice {
    const common = { rule_id: rule.id, organization_id: rule.organization_id, firing_since: since.toISOString(), incident_id: null };
    return (kind === 'resolved'
      ? { ...common, kind, resolved_at: new Date().toISOString() }
      : { ...common, kind, historyId: `h${++this.histories}` }) as AlertNotice;
  }

  /** One transaction: the state of the rule and the notice. Then the incident, and there a worker can die. */
  private async decide(worker: Worker, id: string): Promise<AlertNotice[]> {
    const rule = this.rows.get(id);
    const breaching = !this.calm && this.dice.chance(rule?.state === 'firing' ? 0.7 : 0.1);
    if (!rule?.enabled || (rule.state === 'ok' && !breaching) || (breaching && rule.state === 'firing' && !this.dice.chance(0.2))) return [];
    const kind = !breaching ? 'resolved' : rule.state === 'firing' ? 'renotify' : 'triggered';
    const since = kind === 'triggered' ? new Date() : (rule.last_triggered_at as Date);
    this.write(id, { state: breaching ? 'firing' : 'ok', last_triggered_at: since });
    const notice = this.noticeOf(rule, kind, since);
    this.save(notice);
    if (this.dice.chance(0.3)) await sleep(this.dice.int(10, 2_000));
    if (this.deaths && worker.alive && this.dice.chance(0.1)) {
      this.lostHandOvers++;
      this.killWorker(worker);
      this.startWorker();
    }
    return worker.alive ? [notice] : this.never();
  }

  /** The worst queue: it forgets a job as soon as it ran, so the same key again is a second message. */
  private takeAlert(notice: AlertNotice) {
    const key = alertNotificationJobKey(notice);
    const decided = this.decided.get(key)!;
    if (++decided.taken > 1) {
      if (!this.died) this.fail(`${key} sent twice`);
      return;
    }
    const order = [...this.decided.keys()].indexOf(key);
    // A slow queue may still take a trigger of a rule that was switched off meanwhile: nobody can call it back.
    if (order < (this.lastTaken.get(notice.rule_id) ?? -1) && !decided.dropped) this.fail(`${key} overtaken by a later one of its rule`);
    this.lastTaken.set(notice.rule_id, order);
  }

  /** What must hold after the quiet end. */
  checkNotices() {
    if (this.pending.length > 0) this.fail(`never offered to the end: ${this.pending.map((row) => row.key)}`);
    for (const [key, { taken, dropped }] of this.decided) if (taken === 0 && !dropped) this.fail(`${key} was decided and never sent`);
  }

  private async evaluate(worker: Worker, rule: Rule, worked: () => void): Promise<AlertNotice[]> {
    try {
      return await this.query(worker, rule, worked);
    } finally {
      this.endTry(rule);
    }
  }

  /** 6: while a rule of an organization is due, another one gets its turn and no more. */
  private endTry(rule: Rule) {
    const mine = this.trying.get(rule.id);
    if (!mine) return;
    this.trying.delete(rule.id);
    for (const [waiting, { others }] of this.waitingOrganizations) {
      if (waiting === mine.organization) continue;
      const ms = (others.get(mine.organization) ?? 0) + clock - mine.since;
      others.set(mine.organization, ms);
      // What was going on when it began to wait, and a turn: up to half a minute and the try that ends it.
      if (ms > 100_000 && !this.clockMoved) this.fail(`${waiting} waits while ${mine.organization} is tried for ${ms / 1000} s`);
    }
  }

  private startTurn(worker: Worker, row: Rule, due: Rule[]) {
    this.waitingOrganizations.delete(row.organization_id);
    const inLine = new Set([...this.trying.values()].map((t) => t.organization).concat(row.organization_id));
    const waiting = new Set(due.map((r) => r.organization_id).filter((id) => !inLine.has(id)));
    this.waitingOrganizations = new Map(
      [...waiting].map((id) => {
        const known = this.waitingOrganizations.get(id);
        return [id, known?.worker === worker ? known : { worker, others: new Map() }];
      })
    );
    this.trying.set(row.id, { organization: row.organization_id, since: clock });
  }

  private async query(worker: Worker, rule: Rule, worked: () => void): Promise<AlertNotice[]> {
    const kind = this.kinds.get(rule.id)!;
    const down = inside(this.outages, rule.organization_id);
    const broken = inside(this.errors, rule.organization_id);
    const slow = !this.calm && (kind === 'slow' || (kind === 'flaky' && this.rng.chance(0.3)));
    if (down || slow) {
      await sleep(30_000);
      throw new QueryTimeoutError(30_000);
    }
    if (broken) throw new Error('down');
    if (kind === 'heavy' && !this.calm) await sleep(25_000);
    else if (this.rng.chance(0.1)) await sleep(this.rng.int(10, 2_000));
    worked();
    if (this.rows.get(rule.id)?.enabled) this.checkedAt.set(rule.id, clock);
    return worker.alive ? this.decide(worker, rule.id) : this.never();
  }

  // --- the line

  private startTry(worker: Worker, listed: Rule, round: number): Rule | undefined {
    const row = this.rows.get(listed.id);
    if (!row?.enabled || row.consecutive_timeouts === 0 || roundOf(row) >= round) return undefined;
    const now = new Date(clock + worker.offset);
    // After an outage a lane may have it right now.
    const { running } = worker.pass as unknown as { running: Set<string> };
    const due = this.enabled().filter((r) => r.consecutive_timeouts > 0 && pauseIsOver(r, now, 2) && minuteIsOver(r, now) && !running.has(r.id));
    const own = (r: Rule) => r.organization_id === row.organization_id;
    const last = Math.max(0, ...this.enabled().filter(own).map(roundOf));
    // 1: a round is over only when everybody in the organization had the try.
    const passedOver = due.filter((r) => own(r) && roundOf(r) < last);
    if (round > last && passedOver.length > 0) this.fail(`round ${round} begins without a try of ${passedOver.map((r) => r.id)} in ${last}`);
    // 2: nobody has two tries in a round.
    if ((this.lastRound.get(row.id) ?? 0) >= round) this.fail(`${row.id} tried twice in round ${round}`);
    this.lastRound.set(row.id, round);
    // 1, seen from who waits: while it does, nobody goes more than once in the rest of this round and once in the next.
    for (const other of due) {
      if (other.id === row.id || !own(other)) continue;
      const since = `${other.last_error_at?.getTime()} ${other.updated_at.getTime()}`;
      const known = this.overtaken.get(other.id);
      const by = known?.since === since ? known.by : new Map<string, number>();
      by.set(row.id, (by.get(row.id) ?? 0) + 1);
      // By the clocks of two workers minutes apart a rule can be due for one and not for the other.
      if (by.get(row.id)! > (this.clockMoved ? 4 : 2)) this.fail(`${other.id} waits while ${row.id} is tried for the ${by.get(row.id)}th time`);
      this.overtaken.set(other.id, { since, by });
    }
    this.overtaken.delete(row.id);
    this.startTurn(worker, row, due);
    this.tries++;
    this.write(row.id, { metadata: { ...(row.metadata ?? {}), slowRound: round } });
    return this.rows.get(row.id);
  }

  // --- the queue and who reads it

  private async deliver(worker: Worker, results: AlertEvaluationResult[]): Promise<void> {
    this.handingOver++;
    try {
      if (inside(this.queueSlow)) await sleep(this.rng.int(1_000, 25_000));
      if (inside(this.queueDown)) throw new Error('queue down');
      // The worst moments to die: just before the queue has it, and just after.
      const dies = this.deaths && this.rng.chance(0.2);
      if (!dies || this.rng.chance(0.7)) {
        for (const result of results) {
          if ('rules' in result) this.enqueue(result);
          else this.takeAlert(result);
        }
      }
      if (dies) {
        this.killWorker(worker);
        this.startWorker();
        await this.never();
      }
    } finally {
      this.handingOver--;
    }
  }

  enqueue(message: AlertChecksNotificationData) {
    const key = alertNotificationJobKey(message);
    if (this.accepted.has(key)) return;
    this.accepted.add(key);
    this.queued.push(message);
    this.readQueue();
  }

  /** What queue/jobs/alert-checks.ts does with them. */
  readQueue() {
    if (inside(this.readersDown)) return;
    for (const message of this.queued.splice(0)) {
      if (clock - Date.parse(message.offered_at) <= 60 * MINUTE) {
        this.receive(message);
        continue;
      }
      this.drops++;
      const rules = this.enabled().filter((r) => r.organization_id === message.organization_id) as ToldRule[];
      for (const [rule, checks] of afterDrop(rules, message)) this.write(rule.id, { metadata: withChecks(rule.metadata, checks) });
      if (message.kind === 'checks_failing') {
        for (const { id } of message.rules) this.droppedFor.add(id);
        continue;
      }
      for (const { id } of message.rules) this.told.delete(id);
      if (noneOpen(rules)) this.incidents.delete(message.organization_id);
    }
  }

  /** Whether the rule was switched off after the message about it was decided. */
  private switchedSince(id: string, message: AlertChecksNotificationData): boolean {
    return this.decidedAt.get(message)! <= (this.switchedAt.get(id) ?? -1);
  }

  private receive(message: AlertChecksNotificationData) {
    this.messages++;
    if (message.kind === 'checks_failing') {
      this.incidents.add(message.organization_id);
      for (const { id } of message.rules) {
        // Nobody waits for a rule that was switched off since, and what is on again has started anew.
        if (!this.rows.get(id)?.enabled || this.switchedSince(id, message)) continue;
        // 4: once. A worker that dies before it noted that the queue has the message may repeat it.
        if (this.told.has(id) && !this.died) this.fail(`${id} told twice that it fails`);
        this.told.set(id, clock);
        this.toldLast.set(id, clock);
      }
      return;
    }
    if (message.kind === 'checks_recovered') {
      for (const { id } of message.rules) if (!this.told.delete(id) && !this.died && !this.clockMoved && !this.droppedFor.has(id) && !this.switchedSince(id, message)) this.fail(`${id} works again, but nobody was told that it failed`);
    }
    if (message.still_failing === 0) this.incidents.delete(message.organization_id);
  }

  // --- what users do

  userAction() {
    const rule = this.rng.pick([...this.rows.values()]);
    if (!rule) return;
    const action = this.rng.pick(['switch', 'edit', 'delete', 'add'] as const);
    if (action === 'edit') {
      this.write(rule.id, { last_error: null, last_error_at: null, consecutive_timeouts: 0, updated_at: new Date() });
      if (this.rng.chance(0.3)) this.kinds.set(rule.id, 'quick');
    } else if (action === 'add') {
      if (this.rows.size < 25) this.addRule(rule.organization_id, this.rng.pick(['quick', 'slow']));
    } else if (rule.enabled) {
      const { checks: _checks, ...rest } = (rule.metadata ?? {}) as Record<string, unknown>;
      this.write(rule.id, { enabled: false, state: 'ok', last_error: null, last_error_at: null, consecutive_timeouts: 0, metadata: rest, updated_at: new Date() });
      this.told.delete(rule.id);
      this.switchedAt.set(rule.id, clock);
      const others = this.enabled().filter((r) => r.organization_id === rule.organization_id) as ToldRule[];
      const { message, writes } = afterStop(rule as ToldRule, others.slice(0, 1), new Date());
      for (const [other, checks] of writes) this.write(other.id, { metadata: withChecks(other.metadata, checks) });
      if (message) this.enqueue(message);
      this.dropFiring(rule.id);
      const close = rule.state === 'firing' ? [this.noticeOf(rule, 'resolved', rule.last_triggered_at as Date)] : [];
      close.forEach((notice) => this.save(notice));
      // The API process hands over itself, and a rule is deleted only after that.
      const store = this.noticeStore((work) => async (...args) => await work(...args));
      const offered = handOver(store, rule, close, async (results) => {
        if (inside(this.queueDown)) throw new Error('queue down');
        for (const result of results) this.takeAlert(result as AlertNotice);
      });
      if (action === 'delete') {
        void offered.then(() => {
          this.rows.delete(rule.id);
          this.dropPending((row) => row.rule === rule.id);
        });
      }
    } else {
      this.write(rule.id, { enabled: true, last_evaluated_at: null, updated_at: new Date() });
      this.checkedAt.set(rule.id, clock);
    }
  }

  // --- once a minute

  look() {
    this.readQueue();
    const working = !inside(this.readersDown) && this.workers.some((w) => w.alive) && !inside(this.queueDown) && !inside(this.queueSlow) && this.handingOver === 0;
    this.healthyMinutes = working ? this.healthyMinutes + 1 : 0;
    // 5: the incident is open exactly while somebody who was told waits. A pass may be needed to close it.
    const waiting = new Set([...this.told.keys()].map((id) => this.rows.get(id)!.organization_id));
    for (const organization of new Set([...this.incidents, ...waiting, ...this.wrongIncident.keys()])) {
      const right = this.incidents.has(organization) === waiting.has(organization);
      const minutes = right || !working ? 0 : (this.wrongIncident.get(organization) ?? 0) + 1;
      this.wrongIncident.set(organization, minutes);
      if (minutes > 4) this.fail(`incident of ${organization} ${this.incidents.has(organization) ? 'open' : 'closed'}, told ${[...this.told.keys()]}`);
    }
    // 4: a rule nobody checked for a quarter of an hour is told, with the next message of its organization.
    for (const rule of this.enabled()) {
      const quiet = clock - this.checkedAt.get(rule.id)! < 15 * MINUTE || this.told.has(rule.id) || clock - (this.toldLast.get(rule.id) ?? 0) < 60 * MINUTE;
      const minutes = quiet || this.healthyMinutes < 20 ? 0 : (this.untold.get(rule.id) ?? 0) + 1;
      this.untold.set(rule.id, minutes);
      if (minutes > 14 && !this.clockMoved) this.fail(`${rule.id} unchecked since minute ${(this.checkedAt.get(rule.id)! - T0) / MINUTE} and nobody was told`);
    }
  }
}

async function simulate(seed: number): Promise<World> {
  clock = T0;
  timers = [];
  const world = new World(seed);
  const { rng } = world;
  const minutes = rng.int(60, 150);
  const span = (longest: number, organization?: string): Span => {
    const from = clock + rng.int(0, minutes) * MINUTE;
    return { from, to: from + rng.int(1, longest) * MINUTE, organization };
  };
  const organizations = [...new Set([...world.rows.values()].map((r) => r.organization_id))];
  for (let i = rng.int(0, 2); i > 0; i--) world.outages.push(span(40, rng.chance(0.5) ? rng.pick(organizations) : undefined));
  for (let i = rng.int(0, 2); i > 0; i--) world.errors.push(span(40, rng.pick(organizations)));
  if (rng.chance(0.4)) world.queueDown.push(span(20));
  if (rng.chance(0.4)) world.queueSlow.push(span(20));
  for (let i = rng.int(1, 2); i > 0; i--) world.startWorker();
  const users = rng.chance(0.6);
  if (rng.chance(0.3)) world.readersDown.push(span(120));
  const deaths = rng.chance(0.5);
  world.deaths = deaths;
  const clocks = rng.chance(0.3);

  for (let minute = 1; minute <= minutes; minute++) {
    await advanceTo(T0 + minute * MINUTE);
    if (users && rng.chance(0.1)) world.userAction();
    if (deaths && rng.chance(0.04)) {
      const alive = world.workers.filter((w) => w.alive);
      if (alive.length > 0) world.killWorker(rng.pick(alive));
      if (alive.length <= 1 || rng.chance(0.7)) world.startWorker();
    }
    if (clocks && rng.chance(0.03)) {
      world.clockMoved = true;
      rng.pick(world.workers).offset += rng.int(-10, 10) * MINUTE;
    }
    world.look();
  }

  // A quiet end: everything works, and there is time for the longest wait before "works again".
  world.calm = true;
  world.deaths = false;
  world.readersDown = [];
  world.outages = [];
  world.errors = [];
  world.queueDown = [];
  world.queueSlow = [];
  if (!world.workers.some((w) => w.alive)) world.startWorker();
  for (let minute = 1; minute <= 100; minute++) {
    await advanceTo(T0 + (minutes + minute) * MINUTE);
    world.look();
  }
  for (const rule of world.enabled()) {
    if (rule.consecutive_timeouts > 0 || rule.last_error) world.fail(`${rule.id} still fails at the end`);
    if (checksOf(rule).told || checksOf(rule).sending || checksOf(rule).paged) world.fail(`${rule.id} not settled at the end: ${JSON.stringify(checksOf(rule))}`);
  }
  if (world.told.size > 0) world.fail(`never told that these work again: ${[...world.told.keys()]}`);
  if (world.incidents.size > 0) world.fail(`incidents open at the end: ${[...world.incidents]}`);
  world.checkNotices();
  world.end();
  for (let i = 0; i < 5; i++) await settle();
  // Waits nobody ended: the reads of the dead.
  for (const timer of timers.splice(0)) timer.run();
  for (let i = 0; i < 5; i++) await settle();
  timers = [];
  return world;
}

describe('random hours of the alert pass', () => {
  it(`${ONLY === null ? RUNS : 1} runs keep what must always hold`, async () => {
    const seeds = ONLY === null ? Array.from({ length: RUNS }, (_, i) => i + 1) : [ONLY];
    const failed: string[] = [];
    let tries = 0;
    let messages = 0;
    let drops = 0;
    let alerts = 0;
    let lost = 0;
    for (const seed of seeds) {
      const world = await simulate(seed);
      tries += world.tries;
      messages += world.messages;
      drops += world.drops;
      alerts += world.decided.size;
      lost += world.lostHandOvers;
      if (world.violations.length > 0) failed.push(`seed ${seed}: ${world.violations.join('; ')}`);
      if (failed.length >= 10) break;
    }
    process.stdout.write(`seeds ${seeds[0]} to ${seeds[seeds.length - 1]}: ${tries} tries in line, ${messages} messages, ${drops} dropped, ${alerts} alert notices, ${lost} workers died before the queue had one, ${failed.length} failed\n`);
    expect(failed).toEqual([]);
    // They did happen.
    if (ONLY === null) {
      expect(tries).toBeGreaterThan(10 * RUNS);
      expect(messages).toBeGreaterThan(RUNS);
      expect(alerts).toBeGreaterThan(10 * RUNS);
      expect(lost).toBeGreaterThan(RUNS / 10);
    }
  }, 1_800_000);
});

describe('how long a slow rule waits', () => {
  /** The longest time, in minutes, between two tries of a rule of B in four hours. */
  async function longestWait(rulesOfA: number, rulesOfB: number, others = 0): Promise<number> {
    clock = T0;
    timers = [];
    const world = new World(1, true);
    for (let i = 0; i < rulesOfA; i++) world.addRule('A', 'slow');
    for (let o = 0; o < others; o++) world.addRule(`C${o}`, 'slow');
    for (let i = 0; i < rulesOfB; i++) world.addRule('B', 'slow');
    const mine = [...world.rows.values()].filter((r) => r.organization_id === 'B').map((r) => r.id);
    const last = new Map<string, number>();
    let longest = 0;
    world.startWorker();
    for (let minute = 1; minute <= 240; minute++) {
      await advanceTo(T0 + minute * MINUTE);
      for (const id of mine) {
        const tried = world.rows.get(id)!.last_error_at?.getTime() ?? T0;
        const before = last.get(id) ?? T0;
        last.set(id, tried);
        // First the lanes find out which ones are slow.
        if (before > T0 + 100 * MINUTE) longest = Math.max(longest, tried - before, clock - tried);
      }
    }
    world.end();
    for (let i = 0; i < 5; i++) await settle();
    timers = [];
    expect(world.violations).toEqual([]);
    return longest / MINUTE;
  }

  it('does not depend on how many slow rules another organization has', async () => {
    const waits = [];
    for (const rulesOfA of [1, 8, 20, 40]) waits.push(await longestWait(rulesOfA, 1));
    process.stdout.write(`one rule of B, 1, 8, 20 and 40 of A: ${waits.map((w) => w.toFixed(1))} minutes\n`);
    expect(Math.max(...waits)).toBeLessThanOrEqual(5);
    expect(Math.max(...waits.slice(1)) - Math.min(...waits.slice(1))).toBeLessThanOrEqual(1);
  }, 120_000);

  it('depends on its own, and on how many organizations wait', async () => {
    const own = [await longestWait(20, 5), await longestWait(20, 20)];
    const crowd = await longestWait(20, 1, 10);
    process.stdout.write(`5 and 20 rules of B: ${own.map((w) => w.toFixed(1))} minutes, one with ten more organizations: ${crowd.toFixed(1)}\n`);
    expect(own[0]).toBeLessThanOrEqual(8);
    expect(own[1]).toBeGreaterThan(own[0]);
    expect(own[1]).toBeLessThanOrEqual(30);
    expect(crowd).toBeLessThanOrEqual(12);
  }, 120_000);
});
