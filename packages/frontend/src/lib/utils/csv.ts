// Spreadsheet formula injection: cells starting like a formula, also after blanks, get a leading apostrophe.
function neutralizeFormula(field: string): string {
  return /^\s*[=+\-@\t\r\n＝＋－＠]/.test(field) ? `'${field}` : field;
}

/** RFC 4180: fields holding a comma, a quote or a line break are quoted, quotes doubled. */
export function csvField(raw: string): string {
  const field = neutralizeFormula(raw);
  return /[",\n\r]/.test(field) ? `"${field.replace(/"/g, '""')}"` : field;
}

export function toCsv(headers: string[], rows: string[][]): string {
  return [headers, ...rows].map((row) => row.map(csvField).join(',')).join('\n');
}
