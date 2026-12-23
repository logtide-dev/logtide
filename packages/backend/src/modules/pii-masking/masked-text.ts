/**
 * Tells whether a value taken from a text before masking can still be read in
 * it afterwards. Used on what is derived from the clear text (fields extracted
 * by a pipeline, identifiers), which must not bring back a hidden value.
 */

export const REDACTED = '[REDACTED]';

// `[` ends a label name too: without it, a text that repeats an unclosed
// `[REDACTED_` would be read to its end from each one.
const LABEL_SOURCE = '\\[(?:REDACTED(?:_[^\\[\\]a-z]*)?|HASH:[0-9a-f]{16})\\]';
const LABEL = new RegExp(LABEL_SOURCE);
const ALL_LABELS = new RegExp(LABEL_SOURCE, 'g');
const ONLY_LABEL = new RegExp(`^${LABEL_SOURCE}$`);

/** True when the whole value is what masking writes in place of a hidden one. */
export function isMaskingLabel(value: unknown): value is string {
  return typeof value === 'string' && ONLY_LABEL.test(value);
}

export function containsMaskingLabel(value: string): boolean {
  return LABEL.test(value);
}

/** What masking writes for a rule. Brackets in its name would end the label early. */
export function redactionLabel(ruleName: string): string {
  return `[REDACTED_${ruleName.toUpperCase().replace(/[[\]]/g, '')}]`;
}

// Characters searched per text. A message with thousands of fields would take
// quadratic time on the event loop: past this, values count as hidden.
const MIN_SCANNED = 5_000_000;
const MAX_SCANNED = 100_000_000;
const SCANS_PER_CHARACTER = 40;

export class MaskedText {
  readonly changed: boolean;
  /** True once a value counted as hidden only because the search limit was reached. */
  exhausted = false;
  private scanned = 0;
  private readonly limit: number;
  private bare: { raw: string; masked: string } | null = null;

  constructor(
    readonly raw: string,
    readonly masked: string
  ) {
    this.changed = raw !== masked;
    const size = (raw.length + masked.length) * SCANS_PER_CHARACTER;
    this.limit = Math.min(MAX_SCANNED, Math.max(MIN_SCANNED, size));
  }

  /**
   * True when masking left `value` in sight: it occurs in the clear text, and
   * as many times in the masked one. Labels are not searched, their letters
   * and hash digits are not part of the log.
   */
  shows(value: string): boolean {
    if (!this.changed || value === '') return true;
    this.bare ??= { raw: this.raw.replace(ALL_LABELS, '\0'), masked: this.masked.replace(ALL_LABELS, '\0') };
    if (!this.canScan(this.bare.raw.length + this.bare.masked.length)) return false;
    const before = countOccurrences(this.bare.raw, value);
    return before > 0 && countOccurrences(this.bare.masked, value) >= before;
  }

  /** True when `value`, already masked, is written like that in the masked text. */
  includes(value: string): boolean {
    return this.canScan(this.masked.length) && this.masked.includes(value);
  }

  private canScan(length: number): boolean {
    this.scanned += length;
    if (this.scanned > this.limit) this.exhausted = true;
    return !this.exhausted;
  }
}

function countOccurrences(text: string, value: string): number {
  let count = 0;
  for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + value.length)) count++;
  return count;
}
