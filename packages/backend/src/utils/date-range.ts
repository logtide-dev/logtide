/** What a route that takes a range answers with for a date nobody has data at. */
export const ABSURD_DATE_MESSAGE = '"from" and "to" must be between 1900 and 2199';

export function hasAbsurdDate(...dates: Date[]): boolean {
  return dates.some((date) => {
    const year = date.getUTCFullYear();
    return !(year >= 1900 && year <= 2199);
  });
}

/**
 * A daily series starts with the day holding `from`, counted from `from` on.
 * That point is marked, so a part of a day is never read as a quiet one.
 */
export function markPartialDay<T>(
  points: T[],
  from: Date,
  dayStart: number,
  timeOf: (point: T) => number
): Array<T & { partial?: true }> {
  const cut = from.getTime() > dayStart;
  return points.map(
    (point): T & { partial?: true } => (cut && timeOf(point) === dayStart ? { ...point, partial: true } : point) as T & { partial?: true }
  );
}
