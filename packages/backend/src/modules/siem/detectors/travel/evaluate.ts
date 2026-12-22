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
  violations: Violation[];
}

const byTime = (a: SignIn, b: SignIn) => a.at.getTime() - b.at.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const utcDay = (date: Date) => date.toISOString().slice(0, 10);

/**
 * Every pair of places of one user that the sign-ins show, at a possible speed
 * or not. Each sign-in is compared with the latest one before it at every other
 * spot: that is the shortest time, so if it is possible the older ones are too.
 */
function observe(signIns: SignIn[], fresh: Set<string>, settings: TravelSettings): Map<string, PairHistory> {
  // No two places on earth are further apart in time than this.
  const windowMs = (HALF_EARTH_KM / settings.maxSpeedKmh) * HOUR_MS;
  const lastAt = new Map<string, { signIn: SignIn; place: string }>();
  const pairs = new Map<string, PairHistory>();

  for (const to of signIns) {
    const b = to.place!;
    const here = placeKey(b);
    for (const [spot, last] of lastAt) {
      const ms = to.at.getTime() - last.signIn.at.getTime();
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
      if (!pair) pairs.set(key, (pair = { clean: new Set(), violations: [] }));
      const speed = ms === 0 ? null : effective / (ms / HOUR_MS);
      if (speed !== null && speed <= settings.maxSpeedKmh) {
        pair.clean.add(utcDay(to.at));
      } else {
        pair.violations.push({
          pairKey: key,
          day: utcDay(to.at),
          from: last.signIn,
          to,
          distanceKm: distance,
          effectiveKm: effective,
          speedKmh: speed,
          fresh: fresh.has(to.id) || fresh.has(last.signIn.id),
        });
      }
    }
    lastAt.set(`${here}|${b.lat}|${b.lon}|${b.accuracyKm}`, { signIn: to, place: here });
  }
  return pairs;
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
  const settings = { ...DEFAULT_SETTINGS, ...input.settings };
  const all = [...new Map(input.signIns.map((s) => [s.id, s])).values()].sort(byTime);
  const result: TravelResult = { alerts: [], proposals: [], addressProposals: [], skipped: [] };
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
  const violations: Violation[] = [];
  for (const [key, pair] of observe(usable, new Set(input.fresh), settings)) {
    const expires = confirmed.get(key) ?? -Infinity;

    if (pair.violations.some((v) => v.fresh)) {
      // By day, then the earliest and fastest: it stands for the day.
      const inOrder = [...pair.violations].sort(
        (a, b) => byTime(a.to, b.to) || (b.speedKmh ?? Infinity) - (a.speedKmh ?? Infinity),
      );
      const days = new Set<string>();
      for (const violation of inOrder) {
        if (violation.to.at.getTime() <= expires || days.has(violation.day)) continue;
        days.add(violation.day);
        violations.push(violation);
      }
    }

    const clean = [...pair.clean].sort();
    const stillConfirmed = clean.length > 0 && Date.parse(clean[clean.length - 1]) <= expires;
    if (!pair.violations.length && !alerted.has(key) && !stillConfirmed && clean.length >= PROPOSAL_DAYS) {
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
