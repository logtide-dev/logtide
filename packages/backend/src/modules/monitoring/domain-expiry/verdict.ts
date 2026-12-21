/** What one registry source said about one domain. */
export type RegistryVerdict =
  | { kind: 'ok'; expiresAt: Date }
  | { kind: 'not_published' }
  | { kind: 'not_found' }
  /** Unreachable or unreadable. `refused`: the server asked to be left alone. */
  | { kind: 'unavailable'; refused: boolean };

export const UNAVAILABLE: RegistryVerdict = { kind: 'unavailable', refused: false };

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * Parses the unambiguous date formats registries print. Anything else (notably
 * 03/04/2027) is unreadable, never guessed. A date without a time means the
 * end of that day.
 */
export function parseRegistryDate(raw: string): Date | null {
  const text = raw.trim();
  let year: number;
  let month: number;
  let day: number;
  let time = '23:59:59';
  let zone = 'Z';

  const iso = /^(\d{4})([-./])(\d{2})\2(\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2})?)(?:\.\d+)? ?(Z|UTC|[+-]\d{2}:?\d{2})?)?(?=$|[\s(])/i.exec(text);
  const named = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})(?=$|\s)/.exec(text);
  const yearFirst = /^(\d{4})-([A-Za-z]{3})-(\d{2})\.?(?=$|\s)/.exec(text);
  if (iso) {
    [year, month, day] = [Number(iso[1]), Number(iso[3]), Number(iso[4])];
    if (iso[5]) time = iso[5].length === 5 ? `${iso[5]}:00` : iso[5];
    if (iso[6] && !/^(z|utc)$/i.test(iso[6])) zone = `${iso[6].slice(0, 3)}:${iso[6].slice(-2)}`;
  } else if (named) {
    [year, month, day] = [Number(named[3]), MONTHS.indexOf(named[2].toLowerCase()) + 1, Number(named[1])];
  } else if (yearFirst) {
    [year, month, day] = [Number(yearFirst[1]), MONTHS.indexOf(yearFirst[2].toLowerCase()) + 1, Number(yearFirst[3])];
  } else {
    return null;
  }

  // Round trip the calendar day: Date would turn 30 February into March.
  const calendar = new Date(Date.UTC(year, month - 1, day));
  if (month < 1 || calendar.getUTCMonth() !== month - 1 || calendar.getUTCDate() !== day) return null;
  if (year < 1985 || year > 2200) return null;
  const date = new Date(`${calendar.toISOString().slice(0, 10)}T${time}${zone}`);
  return Number.isNaN(date.getTime()) ? null : date;
}
