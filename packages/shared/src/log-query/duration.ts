// Duration literals of the comparison grammar (`duration:>500ms`).

const UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  ms: 1,
  s: 1000,
  m: 60_000,
  h: 3_600_000,
};

export const DURATION_UNITS = ['ns', 'us', 'ms', 's', 'm', 'h'] as const;

export function isDurationUnit(unit: string): boolean {
  return Object.prototype.hasOwnProperty.call(UNIT_MS, unit);
}

/**
 * Splits a comparison operand into its number and unit, e.g. `1.5s` into
 * `1.5` and `s`. The number is not validated beyond its shape.
 */
export function splitNumberUnit(text: string): { number: string; unit: string } {
  const m = /^(-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)(.*)$/s.exec(text);
  return m ? { number: m[1], unit: m[2] } : { number: '', unit: text };
}

/**
 * Milliseconds of a duration operand: a plain decimal (milliseconds) or a
 * decimal followed by ns, us, ms, s, m or h. Null for anything else or a
 * result that is not finite.
 */
export function parseDurationMs(text: string): number | null {
  const { number, unit } = splitNumberUnit(text);
  if (number === '') return null;
  const scale = unit === '' ? 1 : isDurationUnit(unit) ? UNIT_MS[unit] : null;
  if (scale === null) return null;
  const value = Number(number) * scale;
  return Number.isFinite(value) ? value : null;
}
