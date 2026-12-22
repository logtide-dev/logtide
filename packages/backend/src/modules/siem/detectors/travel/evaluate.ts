import { distanceKm } from './distance.js';
import { comparableIp, companyExits, ipMatcher, pairKey, placeKey, skipReason, userKey } from './places.js';
import type { SignIn, TravelAlert, TravelInput, TravelResult, TravelSettings } from './types.js';

export const DEFAULT_SETTINGS: TravelSettings = {
  maxSpeedKmh: 900,
  minDistanceKm: 500,
  listedRanges: [],
  proxyRanges: [],
};
export const PROPOSAL_DAYS = 3;
export const CONFIRMATION_DAYS = 180;
/** A user's first sign-ins at an address: this long from the first one. */
const FIRST_USE_MS = 86_400_000;

/** Shown to users next to the detector. */
export const TRAVEL_LIMITS =
  'This detector compares sign-ins of one user that are close in time. ' +
  'It does not see someone who signs in when the real user has been away long enough to have travelled there, ' +
  'for example only at night. Nor does it see sign-ins from places within 500 km, or from listed or private ' +
  'addresses. Sign-ins from an address several users share, such as an office or a company VPN, ' +
  'are not compared at all.';
const HOUR_MS = 3_600_000;
const HALF_EARTH_KM = 20_040;

interface Violation extends Omit<TravelAlert, 'key' | 'userKey'> {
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
 * The addresses where this user's first sign-ins are part of an impossible
 * pair. Judged as if there were no company exits, so that an address cannot
 * excuse the very sign-ins that would tell it apart from one.
 */
function suspectAddresses(signIns: SignIn[], pairs: Map<string, PairHistory>, confirmed: Map<string, number>) {
  const firstUse = new Map<string, number>();
  for (const s of signIns) {
    const ip = comparableIp(s.ip);
    if (ip && !firstUse.has(ip)) firstUse.set(ip, s.at.getTime());
  }
  const suspect = new Set<string>();
  for (const [key, pair] of pairs) {
    for (const v of pair.violations) {
      if (v.to.at.getTime() <= (confirmed.get(key) ?? -Infinity)) continue;
      for (const side of [v.from, v.to]) {
        const ip = comparableIp(side.ip);
        if (ip && side.at.getTime() - firstUse.get(ip)! <= FIRST_USE_MS) suspect.add(ip);
      }
    }
  }
  return suspect;
}

/**
 * Judges the sign-ins of one user. Pure: it asks nothing of the clock.
 *
 * Returns the alerts of every pair of places that a fresh sign-in makes
 * impossible, including alerts already raised: the caller keeps one per `key`.
 * Nothing is learned: only a confirmed pair is silent.
 *
 * An address is a company exit when three users share it within seven days,
 * not counting those whose first sign-ins there were impossible, and never for
 * a user who is one of those.
 *
 * The caller must, in one transaction that holds a lock on the user (two
 * workers storing one half each would otherwise both see nothing):
 * store the fresh sign-ins, read all of the user's sign-ins and pairs, call
 * this, insert the alerts with `key` unique, and store `suspectIps`.
 */
export function evaluateTravel(input: TravelInput): TravelResult {
  const settings = { ...DEFAULT_SETTINGS, ...input.settings };
  const all = [...new Map(input.signIns.map((s) => [s.id, s])).values()].sort(byTime);
  const result: TravelResult = { alerts: [], proposals: [], suspectIps: [], exitProposals: [], skipped: [] };
  if (input.excludedUsers.some((u) => userKey(u) === input.userKey)) {
    result.skipped = all.map((s) => ({ id: s.id, reason: 'excluded_user' }));
    return result;
  }

  const filters = {
    isListed: ipMatcher(settings.listedRanges),
    isProxy: ipMatcher(settings.proxyRanges),
    isExit: () => false,
  };
  const candidates = all.filter((signIn) => {
    const reason = skipReason(signIn, filters);
    if (reason) result.skipped.push({ id: signIn.id, reason });
    return !reason;
  });

  const fresh = new Set(input.fresh);
  const confirmed = new Map(input.confirmedPairs.map((c) => [c.pairKey, c.expiresAt.getTime()]));
  const ownSuspect = suspectAddresses(all, observe(candidates, fresh, settings), confirmed);
  result.suspectIps = [...ownSuspect].sort();

  const uses = [
    ...input.ipUses,
    ...all.flatMap((s) => (s.ip ? [{ ip: s.ip, userKey: input.userKey, at: s.at }] : [])),
  ];
  const id = (ip: string, user: string) => `${comparableIp(ip)} ${user}`;
  const suspect = new Set(input.suspectUses.map((u) => id(u.ip, u.userKey)));
  const known = new Set(suspect);
  for (const ip of ownSuspect) suspect.add(id(ip, input.userKey));
  const shared = companyExits(uses);
  const trusted = companyExits(uses.filter((u) => !suspect.has(id(u.ip, u.userKey))));

  const proposedExits = new Set<string>();
  const usable = candidates.filter((signIn) => {
    const ip = comparableIp(signIn.ip);
    if (!ip) return true;
    if (trusted(ip, signIn.at) && !suspect.has(id(ip, input.userKey))) {
      result.skipped.push({ id: signIn.id, reason: 'company_exit' });
      return false;
    }
    if (shared(ip, signIn.at)) proposedExits.add(ip);
    return true;
  });
  result.exitProposals = [...proposedExits].sort().map((ip) => ({
    ip,
    users: new Set(uses.filter((u) => comparableIp(u.ip) === ip).map((u) => u.userKey)).size,
  }));

  // An address that has just turned suspect brings back sign-ins never judged.
  for (const signIn of usable) {
    const ip = comparableIp(signIn.ip);
    if (ip && ownSuspect.has(ip) && !known.has(id(ip, input.userKey))) fresh.add(signIn.id);
  }

  const alerted = new Set(input.alertedPairs);
  for (const [key, pair] of observe(usable, fresh, settings)) {
    const expires = confirmed.get(key) ?? -Infinity;

    if (pair.violations.some((v) => v.fresh)) {
      // By day, then the earliest and fastest: it stands for the day.
      const inOrder = [...pair.violations].sort(
        (a, b) => byTime(a.to, b.to) || (b.speedKmh ?? Infinity) - (a.speedKmh ?? Infinity),
      );
      const days = new Set<string>();
      for (const { fresh: _fresh, ...violation } of inOrder) {
        if (violation.to.at.getTime() <= expires || days.has(violation.day)) continue;
        days.add(violation.day);
        result.alerts.push({ key: `${input.userKey}|${key}|${violation.day}`, userKey: input.userKey, ...violation });
      }
    }

    const clean = [...pair.clean].sort();
    const stillConfirmed = clean.length > 0 && Date.parse(clean[clean.length - 1]) <= expires;
    if (!pair.violations.length && !alerted.has(key) && !stillConfirmed && clean.length >= PROPOSAL_DAYS) {
      result.proposals.push({ pairKey: key, days: clean.length, since: clean[0] });
    }
  }

  return result;
}
