// Calendar days of an IANA time zone, on the Intl database of the runtime.
// Charts and digests use it to fold UTC hours (or quarter hours) into the
// viewer's days, so every storage engine gives the same numbers. A day starts
// at the first instant of its date: it can last 23 or 25 hours, and a day
// whose midnight is skipped starts at 01:00.

export const UTC_ZONE = 'UTC';

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

/** Longer ranges are drawn in UTC days: a chart of days never needs more. */
export const MAX_ZONED_DAYS = 400;
/** Dates outside these are not worth a zone: database and Intl calendars get strange. */
const FIRST_INSTANT = Date.UTC(1970, 0, 1);
const LAST_INSTANT = Date.UTC(2200, 0, 1) - 1;
const chartable = (at: number) => at >= FIRST_INSTANT && at <= LAST_INSTANT;

// One formatter for each zone the runtime knows. A zone can be written in many
// ways, so the spellings only point at it, and only so many are remembered.
const formatters = new Map<string, Intl.DateTimeFormat>();
const spellings = new Map<string, Intl.DateTimeFormat>();
const MAX_SPELLINGS = 2000;

/** How many formatters and spellings are held. */
export const zoneCacheSizes = () => ({ formatters: formatters.size, spellings: spellings.size });

function formatterFor(zone: string): Intl.DateTimeFormat {
  let fmt = spellings.get(zone);
  if (!fmt) {
    const made = new Intl.DateTimeFormat('en-US', {
      timeZone: zone,
      hourCycle: 'h23',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    });
    const { timeZone } = made.resolvedOptions();
    fmt = formatters.get(timeZone) ?? made;
    formatters.set(timeZone, fmt);
    if (spellings.size >= MAX_SPELLINGS) spellings.clear();
    spellings.set(zone, fmt);
  }
  return fmt;
}

/**
 * An IANA zone name (or UTC) that this runtime knows. Offsets ("+05:00") are
 * refused: they are not zones, and databases read their sign the other way.
 */
export function isValidTimeZone(zone: string): boolean {
  if (typeof zone !== 'string' || !/^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/.test(zone)) return false;
  try {
    formatterFor(zone);
    return true;
  } catch {
    return false;
  }
}

/** The wall clock of an instant in the zone, as the UTC instant that reads the same. */
function wallClock(at: number, zone: string): number {
  const parts: Record<string, number> = {};
  for (const p of formatterFor(zone).formatToParts(at)) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second);
}

function offsetAt(at: number, zone: string): number {
  const second = Math.floor(at / 1000) * 1000;
  return wallClock(second, zone) - second;
}

const keyOfWallClock = (wall: number): string => new Date(wall).toISOString().slice(0, 10);

/** The local date of an instant, YYYY-MM-DD. */
export function zonedDayKey(at: number, zone: string): string {
  return keyOfWallClock(at + offsetAt(at, zone));
}

/** The instants that could read `wall` in the zone: one per offset in use around it, earliest first. */
function candidates(wall: number, zone: string): number[] {
  const offsets = new Set([-36, -12, 0, 12, 36].map((h) => offsetAt(wall + h * HOUR_MS, zone)));
  return [...offsets].map((offset) => wall - offset).sort((a, b) => a - b);
}

/**
 * The instant at which the zone reads `day` (YYYY-MM-DD) at `hour`:00. A
 * repeated hour gives its first occurrence, a skipped one the instant the
 * clock jumps to.
 */
export function zonedTimeToInstant(day: string, hour: number, zone: string): number {
  const wall = Date.parse(`${day}T00:00:00Z`) + hour * HOUR_MS;
  const all = candidates(wall, zone);
  const exact = all.find((t) => t + offsetAt(t, zone) === wall);
  // Skipped: the offset from before the jump lands just after it.
  return exact ?? all[all.length - 1];
}

/** First instant of a local date. */
function startOfDay(day: string, zone: string): number {
  const all = candidates(Date.parse(`${day}T00:00:00Z`), zone);
  return all.find((t) => zonedDayKey(t, zone) === day) ?? all[all.length - 1];
}

export function addDays(day: string, days: number): string {
  return keyOfWallClock(Date.parse(`${day}T00:00:00Z`) + days * DAY_MS);
}

/**
 * Starts of the local days holding `from` up to `to`, ascending, at most
 * MAX_ZONED_DAYS + 1 of them. The loop runs on a count, not on a comparison of
 * date strings, which stops making sense after the year 9999.
 */
export function zonedDayStarts(from: number, to: number, zone: string): number[] {
  const first = zonedDayKey(from, zone);
  const between = Math.round((Date.parse(`${zonedDayKey(to, zone)}T00:00:00Z`) - Date.parse(`${first}T00:00:00Z`)) / DAY_MS);
  const count = Number.isFinite(between) ? Math.min(between, MAX_ZONED_DAYS) : 0;
  const out: number[] = [];
  for (let i = 0; i <= count; i++) {
    const day = addDays(first, i);
    const start = startOfDay(day, zone);
    // A date the zone never had (Samoa, 30 December 2011) has no day of its own.
    if (start !== out[out.length - 1]) out.push(start);
  }
  return out;
}

export interface ZonedDays {
  zone: string;
  /** Width of the UTC buckets that add up to whole local days. */
  stepSeconds: 3600 | 900;
  /** Starts of the days holding the range, ascending. */
  starts: number[];
  /** End of the last day. */
  end: number;
}

/**
 * How to draw the days of `zone` over a range from buckets no finer than
 * `finestSeconds`. Null means UTC days: asked for, identical in the range, or
 * the only ones those buckets can give. The caller says which it drew.
 */
export function planZonedDays(
  from: number,
  to: number,
  zone: string | null | undefined,
  finestSeconds: 3600 | 900
): ZonedDays | null {
  if (!zone || zone === UTC_ZONE || !isValidTimeZone(zone)) return null;
  // NaN fails every comparison, so a bad date ends here too.
  if (!(chartable(from) && chartable(to) && to - from <= MAX_ZONED_DAYS * DAY_MS)) return null;
  const starts = zonedDayStarts(from, to, zone);
  const end = startOfDay(addDays(zonedDayKey(to, zone), 1), zone);
  const boundaries = [...starts, end];
  const aligned = (ms: number) => boundaries.every((b) => b % ms === 0);
  if (aligned(DAY_MS)) return null;
  if (aligned(HOUR_MS)) return { zone, stepSeconds: 3600, starts, end };
  if (finestSeconds === 900 && aligned(HOUR_MS / 4)) return { zone, stepSeconds: 900, starts, end };
  return null;
}

/** Index of the day holding `at`, -1 before the first. */
export function dayIndex(starts: number[], at: number): number {
  let low = 0;
  let high = starts.length - 1;
  let found = -1;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (starts[mid] <= at) {
      found = mid;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return found;
}

/**
 * Whether a delivery at `hour`:00 of the zone (on `weekday`, 0 = Sunday, when
 * given) belongs to the hourly run of `now`: the first full UTC hour at or
 * after the local time, so zones with 30 or 45 minutes are served too.
 */
export function isDeliveryDue(now: number, zone: string, hour: number, weekday: number | null): boolean {
  const timeZone = isValidTimeZone(zone) ? zone : UTC_ZONE;
  const run = Math.floor(now / HOUR_MS) * HOUR_MS;
  const today = zonedDayKey(run, timeZone);
  return [addDays(today, -1), today].some((day) => {
    if (weekday !== null && new Date(`${day}T00:00:00Z`).getUTCDay() !== weekday) return false;
    const at = zonedTimeToInstant(day, hour, timeZone);
    return at <= run && at > run - HOUR_MS;
  });
}
