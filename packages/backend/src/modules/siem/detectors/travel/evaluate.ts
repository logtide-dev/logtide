import { distanceKm } from './distance.js';
import { comparableIp, ipMatcher, pairKey, placeKey, sharedAddresses, skipReason, userKey } from './places.js';
import type { SignIn, TravelAlert, TravelInput, TravelResult, TravelSettings } from './types.js';

export const DEFAULT_SETTINGS: TravelSettings = {
  maxSpeedKmh: 900,
  minDistanceKm: 500,
  officeRanges: [],
  vpnRanges: [],
};
export const PROPOSAL_DAYS = 3;
export const CONFIRMATION_DAYS = 180;
/** Distinct places of one user that are judged at once. A person, with VPN exits, stays far below. */
export const MAX_PLACES = 200;
/** Coordinates and radius vary within a place: this many of them are compared at once. */
const MAX_SPOTS = 2 * MAX_PLACES;
const SPOTS_OF_USUAL = 3;
/** Alerts of one judgment of one user. */
export const MAX_ALERTS = 500;
/** Of the places before the new sign-ins: this many of the most used and of the latest always stay. */
export const USUAL_PLACES = 20;
/** Sign-ins compared between two chances to give way, and how long to go on before taking one. */
const SLICE = 16;
const TURN_MS = 10;

/** Shown to users next to the detector. */
export const TRAVEL_LIMITS =
  'This detector compares sign-ins of one user that are close in time. ' +
  'It does not see someone who signs in when the real user has been away long enough to have travelled there, ' +
  'for example only at night. Nor does it see sign-ins from places within 500 km, from private addresses, ' +
  'or from addresses marked as VPN or proxy.';
const HOUR_MS = 3_600_000;
const HALF_EARTH_KM = 20_040;

interface Violation extends Omit<TravelAlert, 'key' | 'userKey' | 'aboutIp' | 'underReview'> {
  fresh: boolean;
}

interface PairHistory {
  /** Days on which the pair was seen at a possible speed. */
  clean: Set<string>;
  /** Seen at an impossible speed at least once. */
  impossible: boolean;
  /** One of those involves a new sign-in. */
  fresh: boolean;
  /** The violation that stands for each day, of those no confirmation excuses. */
  days: Map<string, Violation>;
}

const byTime = (a: SignIn, b: SignIn) => a.at.getTime() - b.at.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const utcDay = (date: Date) => date.toISOString().slice(0, 10);

/**
 * Where the user was before the new sign-ins, the most used and the latest
 * places, and where the sign-ins judged begin. Whatever else arrives, however
 * much, cannot push these out.
 */
function usualPlaces(signIns: SignIn[], fresh: Set<string>, given: string[]): Set<string> {
  const before = signIns.filter((s) => !fresh.has(s.id));
  const count = new Map<string, number>();
  for (const s of before) count.set(placeKey(s.place!), (count.get(placeKey(s.place!)) ?? 0) + 1);
  const usual = new Set([...given, ...[...count].sort((a, b) => b[1] - a[1]).slice(0, USUAL_PLACES).map(([key]) => key)]);
  const latest = new Set<string>();
  const firstNew = signIns.find((s) => fresh.has(s.id))?.at.getTime() ?? Infinity;
  for (let i = before.length - 1; i >= 0 && latest.size < USUAL_PLACES; i--) {
    if (before[i].at.getTime() <= firstNew) latest.add(placeKey(before[i].place!));
  }
  for (const key of latest) usual.add(key);
  // And where the judged stretch of time begins, in case everything arrives at once.
  const first = new Set<string>();
  for (let i = 0; i < signIns.length && first.size < USUAL_PLACES; i++) first.add(placeKey(signIns[i].place!));
  for (const key of first) usual.add(key);
  return usual;
}

/**
 * The sign-ins of at most MAX_PLACES places, or null when there are no more:
 * the usual ones, then the most used up to half, then those with new sign-ins
 * and the latest.
 */
function fewerPlaces(signIns: SignIn[], fresh: Set<string>, usual: Set<string>): SignIn[] | null {
  // `n` counts what was there before only: what arrives now does not make a place usual.
  const places = new Map<string, { n: number; latest: number; fresh: boolean }>();
  for (const s of signIns) {
    const key = placeKey(s.place!);
    let place = places.get(key);
    if (!place) places.set(key, (place = { n: 0, latest: 0, fresh: false }));
    if (!fresh.has(s.id)) place.n++;
    place.latest = Math.max(place.latest, s.at.getTime());
    place.fresh ||= fresh.has(s.id);
  }
  if (places.size <= MAX_PLACES) return null;
  const all = [...places];
  const kept = new Set([...usual].filter((key) => places.has(key)));
  for (const [key] of all.sort(([, a], [, b]) => b.n - a.n || b.latest - a.latest)) {
    if (kept.size >= MAX_PLACES / 2) break;
    kept.add(key);
  }
  for (const [key] of all.sort(([, a], [, b]) => Number(b.fresh) - Number(a.fresh) || b.latest - a.latest)) {
    if (kept.size >= MAX_PLACES) break;
    kept.add(key);
  }
  return signIns.filter((s) => kept.has(placeKey(s.place!)));
}

/**
 * Brings the compared spots back down, a good many at once so that this is not
 * done for each sign-in. A usual place keeps its latest few spots whatever else
 * is seen; of the rest, those used longest ago go.
 */
function forgetSpots(lastAt: Map<string, { signIn: SignIn; place: string }>, usual: Set<string>): void {
  const kept = new Map<string, number>();
  const others: string[] = [];
  const latestFirst = [...lastAt].sort(([, x], [, y]) => y.signIn.at.getTime() - x.signIn.at.getTime());
  for (const [spot, { place }] of latestFirst) {
    const n = kept.get(place) ?? 0;
    if (usual.has(place) && n < SPOTS_OF_USUAL) kept.set(place, n + 1);
    // Further spots of a usual place go like any other.
    else others.push(spot);
  }
  const room = Math.max(0, MAX_PLACES + MAX_PLACES / 2 - (lastAt.size - others.length));
  for (const spot of others.slice(room)) lastAt.delete(spot);
}

/**
 * Every pair of places of one user that the sign-ins show, at a possible speed
 * or not. Each sign-in is compared with the latest one before it at every other
 * spot: that is the shortest time, so if it is possible the older ones are too.
 *
 * Yields between slices. Returns the pairs, and whether there were more spots
 * than are compared.
 */
function* observe(
  signIns: SignIn[],
  fresh: Set<string>,
  settings: TravelSettings,
  excusedUntil: Map<string, number>,
  usual: Set<string>,
): Generator<void, { pairs: Map<string, PairHistory>; crowded: boolean }> {
  // No two places on earth are further apart in time than this.
  const windowMs = (HALF_EARTH_KM / settings.maxSpeedKmh) * HOUR_MS;
  const lastAt = new Map<string, { signIn: SignIn; place: string }>();
  const pairs = new Map<string, PairHistory>();
  let crowded = false;
  let seen = 0;

  for (const to of signIns) {
    if (++seen % SLICE === 0) yield;
    const b = to.place!;
    const here = placeKey(b);
    const at = to.at.getTime();
    // Once for the sign-in: formatting it for every pair is most of the time of a crowded account.
    const day = utcDay(to.at);
    for (const [spot, last] of lastAt) {
      const ms = at - last.signIn.at.getTime();
      if (ms > windowMs) {
        lastAt.delete(spot);
        continue;
      }
      if (last.place === here) continue;
      const a = last.signIn.place!;
      const distance = distanceKm(a, b);
      const effective = distance - (a.accuracyKm ?? 0) - (b.accuracyKm ?? 0);
      // A pair this close can never alert: nothing to judge nor to propose.
      if (effective <= settings.minDistanceKm) continue;

      const key = pairKey(last.place, here);
      let pair = pairs.get(key);
      if (!pair) pairs.set(key, (pair = { clean: new Set(), impossible: false, fresh: false, days: new Map() }));
      const speed = ms === 0 ? null : effective / (ms / HOUR_MS);
      if (speed !== null && speed <= settings.maxSpeedKmh) {
        pair.clean.add(day);
        continue;
      }
      pair.impossible = true;
      const isFresh = fresh.has(to.id) || fresh.has(last.signIn.id);
      pair.fresh ||= isFresh;
      if (at <= (excusedUntil.get(key) ?? -Infinity)) continue;
      // By day: the earliest, and the fastest among those of one sign-in, stands for it.
      const kept = pair.days.get(day);
      if (kept && (kept.to !== to || (kept.speedKmh ?? Infinity) >= (speed ?? Infinity))) continue;
      pair.days.set(day, {
        pairKey: key,
        day,
        from: last.signIn,
        to,
        distanceKm: distance,
        effectiveKm: effective,
        speedKmh: speed,
        fresh: isFresh,
      });
    }
    const spot = `${here}|${b.lat}|${b.lon}|${b.accuracyKm}`;
    lastAt.set(spot, { signIn: to, place: here });
    if (lastAt.size > MAX_SPOTS) {
      forgetSpots(lastAt, usual);
      crowded = true;
    }
  }
  return { pairs, crowded };
}

/**
 * The address an alert most likely hangs on: one already seen in an attack,
 * else the one this user started using last, else the one waiting for review,
 * else the one fewer users have, else that of the later sign-in.
 */
function addressOf(
  alert: Violation,
  context: {
    firstUse: Map<string, number>;
    users: (ip: string) => number;
    isOffice: (ip: string) => boolean;
    pending: Set<string>;
    attack: Set<string>;
  },
): string | null {
  const { firstUse, users, isOffice, pending, attack } = context;
  const sides = [alert.to, alert.from].map((s) => comparableIp(s.ip)).filter((ip): ip is string => ip !== null);
  const known = sides.find((ip) => attack.has(ip));
  if (known) return known;
  return (
    sides
      .filter((ip) => !isOffice(ip))
      .sort(
        (a, b) =>
          firstUse.get(b)! - firstUse.get(a)! ||
          Number(pending.has(b)) - Number(pending.has(a)) ||
          users(a) - users(b),
      )[0] ?? null
  );
}

/**
 * Judges the sign-ins of one user. Pure: it asks nothing of the clock.
 *
 * Returns the alerts of every pair of places that a fresh sign-in makes
 * impossible, including alerts already raised: the caller keeps one per `key`.
 * Nothing is learned and no address is excused by itself: only what an analyst
 * confirmed or marked is silent. `underReview` never removes an alert.
 *
 * The caller must, in one transaction that holds a lock on the user (two
 * workers storing one half each would otherwise both see nothing):
 * store the fresh sign-ins, read all of the user's sign-ins and pairs, call
 * this, store the address proposals (unique per address) and insert the alerts
 * with `key` unique. Alerts with the same `aboutIp` share one incident while the
 * proposal waits: the first opens it and notifies, those `underReview` join it
 * without a notice, opening it with one if it does not exist yet.
 */
export function evaluateTravel(input: TravelInput): TravelResult {
  const judging = judge(input);
  let step = judging.next();
  while (!step.done) step = judging.next();
  return step.value;
}

/** The same judgment, letting requests and other jobs run while it lasts. */
export async function evaluateTravelInTurns(input: TravelInput): Promise<TravelResult> {
  const judging = judge(input);
  let step = judging.next();
  let since = performance.now();
  while (!step.done) {
    if (performance.now() - since >= TURN_MS) {
      await new Promise((resolve) => setImmediate(resolve));
      since = performance.now();
    }
    step = judging.next();
  }
  return step.value;
}

function* judge(input: TravelInput): Generator<void, TravelResult> {
  const settings = { ...DEFAULT_SETTINGS, ...input.settings };
  const all = [...new Map(input.signIns.map((s) => [s.id, s])).values()].sort(byTime);
  const result: TravelResult = { alerts: [], proposals: [], addressProposals: [], skipped: [], crowded: false };
  if (input.excludedUsers.some((u) => userKey(u) === input.userKey)) {
    result.skipped = all.map((s) => ({ id: s.id, reason: 'excluded_user' }));
    return result;
  }

  const isVpn = ipMatcher(settings.vpnRanges);
  const isOffice = ipMatcher(settings.officeRanges);
  const usable = all.filter((signIn) => {
    const reason = skipReason(signIn, isVpn);
    if (reason) result.skipped.push({ id: signIn.id, reason });
    return !reason;
  });

  const confirmed = new Map(input.confirmedPairs.map((c) => [c.pairKey, c.expiresAt.getTime()]));
  const alerted = new Set(input.alertedPairs);
  const fresh = new Set(input.fresh);
  const usual = usualPlaces(usable, fresh, input.usualPlaces ?? []);
  const thinned = fewerPlaces(usable, fresh, usual);
  const observed = yield* observe(thinned ?? usable, fresh, settings, confirmed, usual);
  result.crowded = thinned !== null || observed.crowded;

  let violations: Violation[] = [];
  for (const [key, pair] of observed.pairs) {
    const expires = confirmed.get(key) ?? -Infinity;
    if (pair.fresh) for (const violation of pair.days.values()) violations.push(violation);

    const clean = [...pair.clean].sort();
    const stillConfirmed = clean.length > 0 && Date.parse(clean[clean.length - 1]) <= expires;
    // With places left out, what was never seen impossible may have been.
    if (!result.crowded && !pair.impossible && !alerted.has(key) && !stillConfirmed && clean.length >= PROPOSAL_DAYS) {
      result.proposals.push({ pairKey: key, dates: clean });
    }
  }

  const uses = [
    ...input.ipUses,
    ...all.flatMap((s) => (s.ip ? [{ ip: s.ip, userKey: input.userKey, at: s.at }] : [])),
  ];
  const usersByIp = new Map<string, Set<string>>();
  for (const use of uses) {
    const ip = comparableIp(use.ip);
    if (ip) usersByIp.set(ip, (usersByIp.get(ip) ?? new Set()).add(use.userKey));
  }
  const users = (ip: string) => usersByIp.get(ip)?.size ?? 0;
  const firstUse = new Map<string, number>();
  for (const s of [...(input.firstUses ?? []), ...all]) {
    const ip = comparableIp(s.ip);
    if (ip) firstUse.set(ip, Math.min(firstUse.get(ip) ?? Infinity, s.at.getTime()));
  }

  const pending = new Set(input.pendingAddresses.map((ip) => comparableIp(ip)!));
  const attack = new Set(input.attackAddresses.map((ip) => comparableIp(ip)!));
  const proposed = new Set<string>();
  const shared = sharedAddresses(uses);
  for (const signIn of usable) {
    const ip = comparableIp(signIn.ip);
    if (ip && shared(ip, signIn.at) && !isOffice(ip) && !attack.has(ip)) proposed.add(ip);
  }

  // In a fixed order, so that the same one is first about its address.
  violations.sort((a, b) => byTime(a.to, b.to) || (a.pairKey < b.pairKey ? -1 : 1));
  if (violations.length > MAX_ALERTS) {
    // Those from or to where the user usually is go first, then the latest.
    const atHome = (v: Violation) => Number([v.from, v.to].some((s) => usual.has(placeKey(s.place!))));
    const chosen = new Set([...violations].reverse().sort((a, b) => atHome(b) - atHome(a)).slice(0, MAX_ALERTS));
    violations = violations.filter((v) => chosen.has(v));
    result.crowded = true;
  }
  const raised = new Set<string>();
  const context = { firstUse, users, isOffice, pending, attack };
  for (const { fresh: _fresh, ...violation } of violations) {
    const aboutIp = addressOf({ ...violation, fresh: _fresh }, context);
    const serious =
      input.userAttacked || [violation.from, violation.to].some((s) => attack.has(comparableIp(s.ip)!));
    const underReview = !serious && aboutIp !== null && (pending.has(aboutIp) || raised.has(aboutIp));
    if (aboutIp !== null && !attack.has(aboutIp) && !isOffice(aboutIp)) {
      proposed.add(aboutIp);
      raised.add(aboutIp);
    }
    result.alerts.push({
      key: `${input.userKey}|${violation.pairKey}|${violation.day}`,
      userKey: input.userKey,
      ...violation,
      aboutIp,
      underReview,
    });
  }
  result.addressProposals = [...proposed].sort().map((ip) => ({ ip, users: users(ip) }));

  return result;
}
