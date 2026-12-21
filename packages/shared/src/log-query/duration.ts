// Duration literals of the comparison grammar (`duration:>500ms`).

/** Units that are a power of ten of a millisecond: the exponent shift keeps the result exact. */
const POWER_OF_TEN: Record<string, number> = { ns: -6, us: -3, ms: 0, s: 3 };
const FACTOR_MS: Record<string, number> = { m: 60_000, h: 3_600_000 };

export const DURATION_UNITS = ['ns', 'us', 'ms', 's', 'm', 'h'] as const;

export function isDurationUnit(unit: string): boolean {
  return Object.prototype.hasOwnProperty.call(POWER_OF_TEN, unit) || Object.prototype.hasOwnProperty.call(FACTOR_MS, unit);
}

/**
 * Splits a comparison operand into its number and unit, e.g. `1.5s` into
 * `1.5` and `s`. The number is not validated beyond its shape.
 */
export function splitNumberUnit(text: string): { number: string; unit: string } {
  const m = /^(-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)(.*)$/s.exec(text);
  return m ? { number: m[1], unit: m[2] } : { number: '', unit: text };
}

/** The decimal `number` times 10^shift, read from text so it is the double nearest to the exact value. */
function shiftedDecimal(number: string, shift: number): number {
  const m = /^(-?[0-9]+(?:\.[0-9]+)?)(?:[eE]([+-]?[0-9]+))?$/.exec(number);
  if (!m) return Number.NaN;
  return Number(`${m[1]}e${Number(m[2] ?? 0) + shift}`);
}

/**
 * Milliseconds of a duration operand: a plain decimal (milliseconds) or a
 * decimal followed by ns, us, ms, s, m or h. Null for anything else or a
 * result that is not finite.
 */
export function parseDurationMs(text: string): number | null {
  const { number, unit } = splitNumberUnit(text);
  if (number === '') return null;
  if (unit !== '' && !isDurationUnit(unit)) return null;
  const value = unit in FACTOR_MS ? Number(number) * FACTOR_MS[unit] : shiftedDecimal(number, POWER_OF_TEN[unit] ?? 0);
  return Number.isFinite(value) ? value : null;
}
