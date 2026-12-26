import isSafeRegex from 'safe-regex2';

/**
 * Reads a regular expression without running it, to know which texts it cannot
 * do without and how many steps it can take at worst. Expressions it does not
 * understand have no shape, and are treated as if they could do anything.
 */
export interface RegexShape {
  /** Every one of these lists has a text, in lower case, that a match contains. */
  required: string[][];
  /** The characters of the shortest match. */
  minLength: number;
  /** The most steps a search of a text this long can take. */
  steps(length: number): number;
}

/** An expression that takes no more than this may run on the calling thread: about a millisecond. */
export const INLINE_STEPS = 1_000_000;

/**
 * `ways * length ** degree` is the most ways there are to match from one
 * position, `size` the steps between two choices.
 */
interface Part {
  required: string[][];
  ways: number;
  degree: number;
  size: number;
  minLength: number;
  /** The one character it stands for, when it is that simple. */
  literal?: string;
  /** Matches a position, not a character. */
  zeroWidth?: boolean;
  /** Holds a repeat that can go more than one way. */
  varies?: boolean;
}

class NotUnderstood extends Error {}

const ESCAPED: Record<string, string> = { t: '\t', n: '\n', r: '\r', f: '\f', v: '\v', 0: '\0' };

/** Repeats an expression may have, and how often one with another inside may go around. */
const MAX_REPEATS = 25;

class Reader {
  /** A repeat inside one that goes around without end, or nearly: the work can double at each character. */
  runaway = false;
  repeats = 0;
  private i = 0;
  private depth = 0;

  constructor(private readonly source: string) {}

  read(): Part {
    const part = this.alternatives();
    if (this.i < this.source.length) throw new NotUnderstood();
    return part;
  }

  private alternatives(): Part {
    if (++this.depth > 32) throw new NotUnderstood();
    const all = [this.sequence()];
    while (this.source[this.i] === '|') {
      this.i++;
      all.push(this.sequence());
    }
    this.depth--;
    if (all.length === 1) return all[0];
    // One of the alternatives matches: the longest text of each will do.
    const longest = all.map(({ required }) =>
      required.reduce<string[] | null>((best, texts) => (!best || shortest(texts) > shortest(best) ? texts : best), null)
    );
    return {
      required: longest.every((texts) => texts !== null) ? [[...new Set((longest as string[][]).flat())]] : [],
      ways: all.reduce((sum, p) => sum + p.ways, 0),
      degree: Math.max(...all.map((p) => p.degree)),
      size: all.reduce((sum, p) => sum + p.size, 0),
      minLength: Math.min(...all.map((p) => p.minLength)),
      varies: all.some((p) => p.varies),
    };
  }

  private sequence(): Part {
    const whole: Part = { required: [], ways: 1, degree: 0, size: 1, minLength: 0 };
    let run = '';
    const endRun = () => {
      if (run !== '') whole.required.push([run]);
      run = '';
    };
    while (this.i < this.source.length && this.source[this.i] !== '|' && this.source[this.i] !== ')') {
      const part = this.repeated(this.atom());
      whole.ways *= part.ways;
      whole.degree += part.degree;
      whole.size += part.size;
      whole.minLength += part.minLength;
      whole.varies ||= part.varies;
      if (part.literal !== undefined) {
        run += part.literal;
      } else if (!part.zeroWidth) {
        endRun();
        whole.required.push(...part.required);
      }
    }
    endRun();
    return whole;
  }

  private repeated(part: Part): Part {
    const found = /^(?:([*+?])|\{(\d{1,4})(?:(,)(\d{1,4})?)?\})(\??)/.exec(this.source.slice(this.i, this.i + 12));
    if (!found) return part;
    if (part.zeroWidth) throw new NotUnderstood();
    this.i += found[0].length;
    this.repeats++;
    const [, sign, low, comma, high] = found;
    const min = sign ? (sign === '+' ? 1 : 0) : Number(low);
    const max = sign ? (sign === '?' ? 1 : Infinity) : comma ? (high === undefined ? Infinity : Number(high)) : min;
    if (part.varies && max > MAX_REPEATS) this.runaway = true;
    const varies = part.varies || max !== min;
    const required = min === 0 ? [] : part.literal !== undefined ? [[part.literal]] : part.required;
    const size = part.size * (min + 1);
    const minLength = part.minLength * min;
    if (part.ways === 1 && part.degree === 0) {
      return max === Infinity
        ? { required, ways: 2, degree: 1, size, minLength, varies }
        : { required, ways: Math.max(1, max - min + 1), degree: 0, size, minLength, varies };
    }
    // Several ways each time around: they multiply.
    const degree = part.degree === 0 ? 0 : part.degree * max;
    return { required, ways: (max - min + 1) * part.ways ** max, degree, size, minLength, varies };
  }

  private atom(): Part {
    const c = this.source[this.i++];
    switch (c) {
      case '(':
        return this.group();
      case '[':
        return this.charClass();
      case '.':
        return any();
      case '^':
      case '$':
        return position();
      case '*':
      case '+':
      case '?':
        throw new NotUnderstood();
      case '\\':
        return this.escape();
      default:
        return character(c);
    }
  }

  private group(): Part {
    const start = /^\?(?::|=|!|<=|<!|<[A-Za-z_]\w*>)/.exec(this.source.slice(this.i, this.i + 64))?.[0];
    if (start) this.i += start.length;
    else if (this.source[this.i] === '?') throw new NotUnderstood();
    const inside = this.alternatives();
    if (this.source[this.i++] !== ')') throw new NotUnderstood();
    const look = start !== undefined && /^\?<?[=!]$/.test(start);
    return look ? { ...inside, required: [], minLength: 0, zeroWidth: true } : inside;
  }

  private charClass(): Part {
    // "[Rr]" is how some rules write a letter in either case, "[.]" a plain character.
    const single = /^(?:([A-Za-z])([A-Za-z])|([^\\\]^]))\]/.exec(this.source.slice(this.i, this.i + 3));
    if (single && (single[3] !== undefined || (single[1] !== single[2] && single[1].toLowerCase() === single[2].toLowerCase()))) {
      this.i += single[0].length;
      return character(single[3] ?? single[1]);
    }
    if (this.source[this.i] === '^') this.i++;
    for (; this.i < this.source.length; this.i++) {
      const c = this.source[this.i];
      if (c === '\\') this.i++;
      else if (c === ']') {
        this.i++;
        return any();
      }
    }
    throw new NotUnderstood();
  }

  private escape(): Part {
    const c = this.source[this.i++];
    if (c === undefined) throw new NotUnderstood();
    if ('dDwWsS'.includes(c)) return any();
    if (c === 'b' || c === 'B') return position();
    if (c === 'x' || c === 'u') {
      const digits = this.source.slice(this.i, this.i + (c === 'x' ? 2 : 4));
      if (digits.length !== (c === 'x' ? 2 : 4) || !/^[0-9a-fA-F]+$/.test(digits)) throw new NotUnderstood();
      this.i += digits.length;
      return character(String.fromCharCode(parseInt(digits, 16)));
    }
    if (c === '0' && /\d/.test(this.source[this.i] ?? '')) throw new NotUnderstood();
    if (Object.prototype.hasOwnProperty.call(ESCAPED, c)) return character(ESCAPED[c]);
    // Back references, \p, \c and \k among them.
    if (/[A-Za-z0-9]/.test(c)) throw new NotUnderstood();
    return character(c);
  }
}

const any = (): Part => ({ required: [], ways: 1, degree: 0, size: 1, minLength: 1 });
const position = (): Part => ({ required: [], ways: 1, degree: 0, size: 1, minLength: 0, zeroWidth: true });
/** Beyond ASCII, capitals do not always pair up one to one. */
const character = (c: string): Part => (c.charCodeAt(0) < 128 ? { ...any(), literal: c.toLowerCase() } : any());

const shortest = (texts: string[]) => Math.min(...texts.map((t) => t.length));

/**
 * Whether an expression may be run at all, always within the time limit.
 * safe-regex2 refuses every repeat inside another; one that goes around a few
 * times at most, as in "(\\d{1,3},){2}", is fine.
 */
export function isAcceptable(pattern: string): boolean {
  if (isSafeRegex(pattern)) return true;
  const reader = new Reader(pattern);
  try {
    reader.read();
  } catch (error) {
    if (error instanceof NotUnderstood) return false;
    throw error;
  }
  return !reader.runaway && reader.repeats <= MAX_REPEATS;
}

export function regexShape(pattern: string): RegexShape | null {
  let whole: Part;
  try {
    whole = new Reader(pattern).read();
  } catch (error) {
    if (error instanceof NotUnderstood) return null;
    throw error;
  }
  const { ways, degree, size, required, minLength } = whole;
  return {
    required,
    minLength,
    // From every position, along every way, there and back. "^" is not trusted to save any.
    steps: (length) => (length + 1) * ways * Math.max(1, length) ** degree * size * 2,
  };
}

/** Whether a text has what the expression cannot do without. */
export function mayMatch(shape: RegexShape, text: string): boolean {
  if (text.length < shape.minLength) return false;
  if (shape.required.length === 0) return true;
  const lower = text.toLowerCase();
  return shape.required.every((texts) => texts.some((t) => lower.includes(t)));
}
