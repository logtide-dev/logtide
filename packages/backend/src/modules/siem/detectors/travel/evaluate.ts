import { distanceKm } from './distance.js';
import { companyExits, ipMatcher, pairKey, placeKey, skipReason } from './places.js';
import type { SignIn, TravelAlert, TravelInput, TravelResult, TravelSettings } from './types.js';

export const DEFAULT_SETTINGS: TravelSettings = {
  maxSpeedKmh: 900,
  minDistanceKm: 500,
  listedRanges: [],
  proxyRanges: [],
};
export const LEARN_DAYS = 3;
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
      // A pair this close can never alert: nothing to judge nor to learn.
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

/** The third day of clean observations before the first impossible one, if there are three. */
function learnedSince({ clean, violations }: PairHistory): string | null {
  const firstViolation = violations.reduce((min, v) => (v.day < min ? v.day : min), '9999');
  const days = [...clean].filter((d) => d < firstViolation).sort();
  return days[LEARN_DAYS - 1] ?? null;
}

/**
 * Judges the sign-ins of one user. Pure: the same stored facts give the same
 * answer in whatever order they arrived.
 *
 * Returns the alerts of every pair of places that a fresh sign-in makes
 * impossible, including alerts already raised: the caller keeps one per `key`.
 *
 * The caller must, in one transaction that holds a lock on the user (two
 * workers storing one half each would otherwise both see nothing):
 * store the fresh sign-ins, read all of the user's sign-ins and pairs, call
 * this, insert the alerts with `key` unique, and store `learned`, keeping the
 * earliest day and dropping the pairs that alerted.
 */
export function evaluateTravel(input: TravelInput): TravelResult {
  const settings = { ...DEFAULT_SETTINGS, ...input.settings };
  const all = [...new Map(input.signIns.map((s) => [s.id, s])).values()].sort(byTime);
  const filters = {
    isListed: ipMatcher(settings.listedRanges),
    isProxy: ipMatcher(settings.proxyRanges),
    isExit: companyExits([
      ...input.ipUses,
      ...all.flatMap((s) => (s.ip ? [{ ip: s.ip, userKey: input.userKey, at: s.at }] : [])),
    ]),
  };

  const skipped: TravelResult['skipped'] = [];
  const usable = all.filter((signIn) => {
    const reason = skipReason(signIn, filters);
    if (reason) skipped.push({ id: signIn.id, reason });
    return !reason;
  });

  const confirmed = new Set(input.confirmedPairs);
  const alerted = new Set(input.alertedPairs);
  const alerts: TravelAlert[] = [];
  const learned: TravelResult['learned'] = [];

  for (const [key, pair] of observe(usable, new Set(input.fresh), settings)) {
    if (confirmed.has(key)) continue;
    const fromHistory = alerted.has(key) ? null : learnedSince(pair);
    const stored = input.learnedPairs[key];
    let hasAlerted = alerted.has(key);

    if (pair.violations.some((v) => v.fresh)) {
      // By day, then the earliest and fastest: it stands for the day.
      const inOrder = [...pair.violations].sort(
        (a, b) => byTime(a.to, b.to) || (b.speedKmh ?? Infinity) - (a.speedKmh ?? Infinity),
      );
      const days = new Set<string>();
      for (const { fresh: _fresh, ...violation } of inOrder) {
        const known = !hasAlerted && (fromHistory !== null || (stored !== undefined && violation.day > stored));
        if (known || days.has(violation.day)) continue;
        days.add(violation.day);
        hasAlerted = true;
        alerts.push({ key: `${input.userKey}|${key}|${violation.day}`, userKey: input.userKey, ...violation });
      }
    }

    if (!hasAlerted && fromHistory !== null) learned.push({ pairKey: key, since: fromHistory });
  }

  return { alerts, learned, skipped };
}
