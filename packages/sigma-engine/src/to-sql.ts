import { parseCondition, resolveSelectionName, selectionNames, selectionsMatching, type ConditionNode } from './condition-parser.js';
import { readCidr, SigmaFieldMatcher } from './field-matcher.js';
import { parseFieldKey, type ParsedKey } from './modifiers.js';
import { ipBounds } from './portable.js';
import { classFor, lettersOf, RegexConversionError, regexForSql, type Range } from './regex-sql.js';
import { splitInlineFlags } from './regex-source.js';
import { checkRuleSupport } from './support-check.js';
import type { ParsedSigmaRule } from './types.js';
import { ANY_MANY, ANY_ONE, DASH, literalText, tokenize, WINDASH_CHARS, type Token } from './value-pattern.js';

export type SqlDialect = 'postgres' | 'clickhouse';
/** `number` is for fractions: they are compared as numbers, never searched as text. */
export type SqlColumnType = 'text' | 'integer' | 'number' | 'boolean';

/**
 * Where a field is kept: the name of a column, or an SQL expression of yours
 * such as `data->>'user'`, which is written into the query as it is.
 */
export type SqlColumn = string | { column: string; type?: SqlColumnType } | { sql: string; type?: SqlColumnType };

export interface SqlOptions {
  dialect: SqlDialect;
  /** "events" or "schema.events". */
  table: string;
  /** Rule field to column. A field that is not here is an error. */
  columns: Record<string, SqlColumn>;
  /** The columns keywords are searched in. Without them, a rule with keywords is an error. */
  keywords?: readonly SqlColumn[];
  /** The columns to return; all of them when left out. */
  select?: readonly string[];
}

export interface SqlQuery {
  sql: string;
  /** Only the condition, for a query of your own. */
  where: string;
  /** PostgreSQL: a list for $1, $2… ClickHouse: by name, for {p1:String}. */
  params: unknown[] | Record<string, unknown>;
}

export interface SqlProblem {
  code: string;
  message: string;
  /** Where in the rule, for example `detection.selection.Image`. */
  path: string;
}

/** The rule cannot become a query that finds the same events. */
export class SqlConversionError extends Error {
  constructor(readonly problems: readonly SqlProblem[]) {
    super(`The rule cannot be converted: ${problems.map((p) => `${p.path}: ${p.message}`).join('; ')}`);
    this.name = 'SqlConversionError';
  }
}

/** Raised for one value; the place in the rule is added where it is caught. */
class Refusal extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message);
  }
}

interface Field {
  sql: string;
  type: SqlColumnType;
}

const TRUE = 'TRUE';
const FALSE = 'FALSE';

const group = (parts: string[], word: 'AND' | 'OR'): string => {
  const nothing = word === 'AND' ? TRUE : FALSE;
  const decided = word === 'AND' ? FALSE : TRUE;
  const left = [...new Set(parts)].filter((p) => p !== nothing);
  if (left.includes(decided)) return decided;
  if (left.length === 0) return nothing;
  return left.length === 1 ? left[0] : `(${left.join(` ${word} `)})`;
};
const both = (...parts: string[]) => group(parts, 'AND');
const any = (parts: string[]) => group(parts, 'OR');
const negated = (part: string) => (part === TRUE ? FALSE : part === FALSE ? TRUE : `NOT (${part})`);

/** Whether a value in small letters has some whose capitals a database may not know. */
const needsSpelling = (small: string) => [...small].some((c) => c > '\x7f' && c.length === 1 && lettersOf(c).length > 1);

const OCTET = '(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])';
const V4 = `${OCTET}(?:\\.${OCTET}){3}`;
const V6 = (() => {
  const h = '[0-9A-Fa-f]{1,4}';
  const forms = [`(?:${h}:){7}${h}`, `(?:${h}:){6}${V4}`];
  // "::" stands for at least one group, and a dotted end for two.
  for (let head = 0; head <= 7; head++) {
    const start = head === 0 ? '' : `${h}(?::${h}){${head - 1}}`;
    const ends = head === 7 ? [] : [`(?:${h}:){0,${6 - head}}${h}`];
    if (head <= 5) ends.push(`(?:${h}:){0,${5 - head}}${V4}`);
    forms.push(`${start}::${ends.length === 0 ? '' : `(?:${ends.join('|')})?`}`);
  }
  return `(?:${forms.join('|')})`;
})();

/**
 * Writes a rule as a query that finds the events the engine would match, with
 * every value as a parameter. NULL stands for a field the event does not have.
 * It throws SqlConversionError rather than write a query with another meaning.
 */
export function toSql(rule: ParsedSigmaRule, options: SqlOptions): SqlQuery {
  const support = checkRuleSupport(rule);
  if (!support.supported) throw new SqlConversionError(support.problems);

  const writer = new Writer(options);
  const where = writer.detection(rule.detection);
  if (writer.problems.length > 0) throw new SqlConversionError(writer.problems);
  const table = options.table.split('.').map(writer.name).join('.');
  const list = options.select?.length ? options.select.map(writer.name).join(', ') : '*';
  const { values } = writer;
  return {
    sql: `SELECT ${list} FROM ${table} WHERE ${where}`,
    where,
    params: options.dialect === 'postgres' ? values : Object.fromEntries(values.map((v, i) => [`p${i + 1}`, v])),
  };
}

class Writer {
  readonly problems: SqlProblem[] = [];
  readonly values: unknown[] = [];
  private readonly known = new Map<string, string>();
  private readonly pg: boolean;

  constructor(private readonly options: SqlOptions) {
    this.pg = options.dialect === 'postgres';
  }

  readonly name = (name: string): string =>
    this.pg ? `"${name.replaceAll('"', '""')}"` : `\`${name.replace(/[\\`]/g, '\\$&')}\``;

  /** A value, as the parameter that stands for it. */
  private param(value: string | number): string {
    if (typeof value === 'string') {
      if (value.includes('\0')) throw new Refusal('zero_byte', 'A zero byte cannot be searched');
      if (/[\ud800-\udfff]/.test(value.replace(/[\ud800-\udbff][\udc00-\udfff]/g, ''))) {
        throw new Refusal('invalid_text', 'The value holds half a character');
      }
    }
    const kind = typeof value === 'string' ? 0 : Number.isSafeInteger(value) ? 1 : 2;
    const key = `${kind}${value}`;
    let written = this.known.get(key);
    if (!written) {
      const n = this.values.push(value);
      written = this.pg
        ? `$${n}::${['text', 'bigint', 'double precision'][kind]}`
        : `{p${n}:${['String', 'Int64', 'Float64'][kind]}}`;
      this.known.set(key, written);
    }
    return written;
  }

  detection(block: Record<string, any>): string {
    const names = selectionNames(block);
    const written = new Map<string, string>();
    const selection = (name: string) => {
      let sql = written.get(name);
      if (sql === undefined) written.set(name, (sql = this.selection(block[name], `detection.${name}`)));
      return sql;
    };
    const node = (n: ConditionNode): string => {
      switch (n.type) {
        case 'selection':
          return selection(resolveSelectionName(n.name, names)!);
        case 'not':
          return negated(node(n.node));
        case 'and':
          return both(...n.nodes.map(node));
        case 'or':
          return any(n.nodes.map(node));
        case 'of': {
          const parts = selectionsMatching(n.pattern, names).map(selection);
          const count = n.count ?? parts.length;
          if (count > parts.length) return FALSE;
          if (count === parts.length) return both(...parts);
          if (count === 1) return any(parts);
          return `(${parts.map((p) => `CASE WHEN ${p} THEN 1 ELSE 0 END`).join(' + ')}) >= ${count}`;
        }
      }
    };
    return any(([] as string[]).concat(block.condition).map((c) => node(parseCondition(c))));
  }

  private selection(selection: unknown, path: string): string {
    if (!Array.isArray(selection)) return this.map(selection as Record<string, unknown>, path);
    if (typeof selection[0] === 'object') return any(selection.map((map, i) => this.map(map, `${path}[${i}]`)));
    return this.keywords(selection, parseFieldKey(''), path);
  }

  private map(map: Record<string, unknown>, path: string): string {
    return both(
      ...Object.entries(map).map(([name, value]) => {
        const key = parseFieldKey(name);
        const where = `${path}.${name}`;
        const wanted = Array.isArray(value) ? value : [value];
        if (key.field === '') return this.keywords(wanted, key, where);
        return this.at(where, () => {
          const { columns } = this.options;
          if (!Object.prototype.hasOwnProperty.call(columns, key.field)) {
            throw new Refusal('unknown_column', `No column is given for the field "${key.field}"`);
          }
          // Its two sides would have to be folded in the database, which knows only A to Z.
          if (key.fieldRef) throw new Refusal('fieldref', '|fieldref cannot be converted');
          const field = this.field(columns[key.field]);
          if (key.exists) return `${field.sql} IS ${value === true ? 'NOT ' : ''}NULL`;
          return this.comparisons([field], wanted, key);
        });
      })
    );
  }

  private keywords(values: unknown[], key: ParsedKey, path: string): string {
    return this.at(path, () => {
      const columns = this.options.keywords ?? [];
      if (columns.length === 0) throw new Refusal('keywords', 'The rule searches the whole event: say in which columns with "keywords"');
      // The engine reads texts and numbers of an event, not its true and false.
      const fields = columns.map((c) => this.field(c)).filter((f) => f.type !== 'boolean');
      return this.comparisons(fields, values, { ...key, comparator: key.comparator ?? 'contains' });
    });
  }

  private at(path: string, work: () => string): string {
    try {
      return work();
    } catch (error) {
      if (!(error instanceof Refusal || error instanceof RegexConversionError)) throw error;
      this.problems.push({ code: error instanceof Refusal ? error.code : 'regex', message: error.message, path });
      return FALSE;
    }
  }

  private field(column: SqlColumn): Field {
    if (typeof column === 'string') return { sql: this.name(column), type: 'text' };
    return { sql: 'sql' in column ? `(${column.sql})` : this.name(column.column), type: column.type ?? 'text' };
  }

  /** Whether one (with |all: each) of the rule values fits one of the fields. */
  private comparisons(fields: Field[], values: unknown[], key: ParsedKey): string {
    const wanted = [...new Set(values)];
    if (key.all) return both(...wanted.map((value) => any(fields.map((field) => this.fits(field, [value], key)))));
    return any(fields.map((field) => this.fits(field, wanted, key)));
  }

  /** Whether one of the rule values fits this field. NULL is "no", so that "not" of it is "yes". */
  private fits(field: Field, values: unknown[], key: ParsedKey): string {
    if (values[0] === null) return `${field.sql} IS NULL`;
    const texts = values.map(String);
    const parts = key.comparator === 'cidr' ? [this.cidr(field, texts)] : this.oneByOne(field, texts, key);
    return both(`${field.sql} IS NOT NULL`, any(parts));
  }

  private oneByOne(field: Field, values: string[], key: ParsedKey): string[] {
    /** What is compared for plain equality, with the values it may be. */
    const plain = new Map<string, Set<string>>();
    const others: string[] = [];
    for (const value of values) {
      const equality = this.equality(field, value, key);
      if (equality === 'never') continue;
      if (equality === null) others.push(this.compare(field, value, key));
      else plain.set(equality[0], (plain.get(equality[0]) ?? new Set()).add(equality[1]));
    }
    const lists = [...plain].map(([left, right]) =>
      right.size === 1 ? `${left} = ${[...right][0]}` : `${left} IN (${[...right].join(', ')})`
    );
    return [...lists, ...others];
  }

  /** The two sides of a plain equality; null when the value asks for something else. */
  private equality(field: Field, value: string, key: ParsedKey): [left: string, right: string] | 'never' | null {
    if (key.comparator || key.windash || key.encodings.length > 0) return null;
    const literal = literalText(value);
    if (literal === null) return null;
    if (field.type === 'integer' || field.type === 'number') {
      const number = Number(literal);
      const usable = field.type === 'number' ? Number.isFinite(number) : Number.isSafeInteger(number);
      if (usable && String(number) === literal) return [field.sql, this.param(number)];
      // A number is never written that way.
      if (field.type === 'number') return 'never';
    }
    const wanted = this.foldedValue(literal, key.cased);
    if (!key.cased && needsSpelling(wanted)) return null;
    return [this.folded(field, key.cased), this.param(wanted)];
  }

  private compare(field: Field, value: string, key: ParsedKey): string {
    switch (key.comparator) {
      case 're': {
        const { pattern, flags } = splitInlineFlags(value);
        const written = regexForSql(pattern, flags + key.reFlags, this.options.dialect);
        const text = this.text(field);
        // An empty expression is found in every text.
        return written === '' ? TRUE : this.matches(text, written);
      }
      case 'gt':
      case 'gte':
      case 'lt':
      case 'lte': {
        if (field.type === 'boolean') return FALSE;
        if (field.type === 'text') throw new Refusal('needs_number', `|${key.comparator} needs a column of type "integer" or "number"`);
        const number = Number(value);
        if (!Number.isFinite(number)) throw new Refusal('needs_number', `|${key.comparator} needs a finite number`);
        const operator = { gt: '>', gte: '>=', lt: '<', lte: '<=' }[key.comparator];
        return `${field.sql} ${operator} ${this.param(number)}`;
      }
    }
    const texts = key.encodings.length > 0 ? SigmaFieldMatcher.encode(value, key).map((form) => form.split('')) : null;
    if (texts) return any(texts.map((form) => this.like(field, form.map((c) => this.foldedValue(c, key.cased)), key)));
    return this.like(field, tokenize(this.foldedValue(value, key.cased), key.windash), key);
  }

  private text(field: Field): string {
    if (field.type === 'number') throw new Refusal('needs_text', 'A column of type "number" cannot be searched as text');
    if (field.type === 'text') return this.pg ? `${field.sql} COLLATE "C"` : field.sql;
    return this.pg ? `${field.sql}::text COLLATE "C"` : `toString(${field.sql})`;
  }

  private folded(field: Field, cased: boolean): string {
    return cased ? (this.pg ? `(${this.text(field)})` : this.text(field)) : `lower(${this.text(field)})`;
  }

  /**
   * A rule value in small letters. In the query only A to Z are folded, since
   * databases do not agree on the others: a value that has some is searched with
   * every form of them written out, see `spelled`.
   */
  private foldedValue(value: string, cased: boolean): string {
    if (cased) return value;
    const small = value.toLowerCase();
    if (/[\u03c2\u03c3]|i\u0307/.test(small) || [...small].some((c) => c.length === 2 && c.toUpperCase() !== c)) {
      throw new Refusal('not_ascii', 'The Greek sigma, the dotted capital I and some rare alphabets can only be compared with |cased');
    }
    return small;
  }

  private like(field: Field, tokens: Token[], key: ParsedKey): string {
    const before = key.comparator === 'contains' || key.comparator === 'endswith';
    const after = key.comparator === 'contains' || key.comparator === 'startswith';
    if (!key.cased && needsSpelling(tokens.filter((t) => typeof t === 'string').join(''))) {
      return this.spelled(field, tokens, before, after);
    }
    const body = tokens
      .map((t) => (t === ANY_MANY ? '%' : t === ANY_ONE ? '_' : t === DASH ? '-' : /[%_\\]/.test(t) ? `\\${t}` : t))
      .join('');
    let text = this.folded(field, key.cased);
    // Every dash of the value stands for all of them, so all of them become one.
    if (tokens.includes(DASH)) {
      const dashes = this.param(WINDASH_CHARS.join(''));
      text = `${this.pg ? 'translate' : 'translateUTF8'}(${text}, ${dashes}, ${this.param('-'.repeat(WINDASH_CHARS.length))})`;
    }
    return `${text} LIKE ${this.param(`${before ? '%' : ''}${body}${after ? '%' : ''}`)}`;
  }

  /** The value as an expression that names each form of each letter. */
  private spelled(field: Field, tokens: Token[], before: boolean, after: boolean): string {
    const oneOf = (set: Range[]) => classFor(set, this.options.dialect);
    const anything = oneOf([[0, 0x10ffff]]);
    const body = tokens
      .map((t) => {
        if (t === ANY_MANY) return `${anything}*`;
        if (t === ANY_ONE) return anything;
        if (t === DASH) return oneOf(WINDASH_CHARS.map((c) => [c.charCodeAt(0), c.charCodeAt(0)]));
        return t >= '\ud800' && t <= '\udfff' ? t : oneOf(lettersOf(t));
      })
      .join('');
    return this.matches(this.text(field), `${before ? '' : '^'}${body}${after ? '' : '$'}`);
  }

  private matches(text: string, pattern: string): string {
    return this.pg ? `${text} ~ ${this.param(pattern)}` : `match(${text}, ${this.param(pattern)})`;
  }

  /** The address is read as the engine does: blanks, a zone and leading zeros do not count, and IPv4 is ::ffff:IPv4. */
  private cidr(field: Field, ranges: string[]): string {
    const blank = regexForSql('\\s*', '', this.options.dialect);
    const extract = this.param(`^${blank}([0-9A-Fa-f:.]+)(?:${blank}$|%)`);
    const text = this.text(field);
    const raw = this.pg ? `substring(${text} from ${extract})` : `extract(ifNull(${text}, ''), ${extract})`;
    const zeros = `${raw}, ${this.param('(^|[.:])0+([0-9])')}, ${this.param('\\1\\2')}`;
    const stripped = this.pg ? `regexp_replace(${zeros}, 'g')` : `replaceRegexpAll(${zeros})`;
    const address = `(CASE WHEN ${this.matches(raw, '\\.')} THEN ${stripped} ELSE ${raw} END)`;
    const isV4 = this.matches(address, `^${V4}$`);
    const isV6 = this.matches(address, `^${V6}$`);

    const networks = ranges.map((range) => readCidr(range)!);
    if (this.pg) {
      // An IPv4 network is 96 bits into the IPv6 ones.
      const known = networks.map(([network, bits]) => `${ipBounds(network, bits)![0]}/${network.includes(':') ? bits : bits + 96}`);
      const list = `ARRAY[${[...new Set(known)].map((n) => `${this.param(n)}::inet`).join(', ')}]`;
      const mapped = `CASE WHEN ${isV4} THEN '::ffff:' || ${address} WHEN ${isV6} THEN ${address} END`;
      return `coalesce((${mapped})::inet <<= ANY (${list}), FALSE)`;
    }
    const inside = networks.map(([network, bits]) => {
      const [from, to] = ipBounds(network, bits)!.map((edge) => `toIPv6(${this.param(edge)})`);
      return `toIPv6OrNull(${address}) BETWEEN ${from} AND ${to}`;
    });
    return `((${isV4} OR ${isV6}) AND ifNull(${any(inside)}, FALSE))`;
  }
}
