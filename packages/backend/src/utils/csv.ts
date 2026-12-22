/**
 * Cells of the CSV exports. A spreadsheet runs a cell that starts like a
 * formula, whatever quotes are around it: such a text gets an apostrophe in front.
 */
const STARTS_LIKE_FORMULA = /^\s*[=+\-@\t\r\n＝＋－＠]/;

export function asText(value: string): string {
  return STARTS_LIKE_FORMULA.test(value) ? `'${value}` : value;
}

/** A cell, quoted only when it has to be. */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  const text = typeof value === 'string' ? asText(value) : String(value);
  return /[",;\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
