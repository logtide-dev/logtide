import { parseCondition, resolveSelectionName, selectionNames, selectionsMatching, type ConditionNode } from './condition-parser.js';
import { foldedFieldTexts, foldedLogTexts, newBudget, SigmaFieldMatcher } from './field-matcher.js';
import { parseFieldKey, type ParsedKey } from './modifiers.js';
import { regexShape } from './regex-shape.js';
import { splitInlineFlags } from './regex-source.js';
import { TextSearch } from './text-search.js';
import { tokenize } from './value-pattern.js';

/**
 * Which rules can match an event at all. For each rule it finds clues: facts
 * about an event, one of which must be true for the rule to match. An event is
 * then read once, and only the rules with a clue in it are worth evaluating.
 * A rule without such clues is always a candidate, so nothing is ever missed.
 */
type Detection = Record<string, any>;

/** Field "" is the text of the whole event. `text` is in lower case. */
interface Clue {
  field: string;
  kind: 'present' | 'equals' | 'contains';
  text: string;
}

/** One of these holds whenever the rule does; null when nothing can be said. */
type Clues = Clue[] | null;

/** Longer texts are cut: what is left still has to be there, and the search stays small. */
const MAX_TEXT = 24;
/** Beyond this many clues a rule is worth evaluating every time. */
const MAX_CLUES = 5000;

const LAST_EVENT = 0xffffffff;

const idOf = (clue: Clue) => `${clue.kind}\0${clue.field}\0${clue.text}`;
const isAscii = (text: string) => /^[\x00-\x7f]*$/.test(text);

const anyOf = (all: Clues[]): Clues => (all.some((c) => c === null) ? null : (all as Clue[][]).flat());

class Chooser {
  /** How many rules look for the same thing: what many look for is common in events too. */
  private readonly uses = new Map<string, number>();
  private counting = true;

  constructor(private readonly detections: readonly Detection[]) {
    for (const detection of detections) this.rule(detection);
    this.counting = false;
  }

  /** A rough chance that an event has one of the clues. */
  private chance(clues: Clue[]): number {
    let sum = 0;
    for (const clue of clues) {
      const shared = (this.uses.get(idOf(clue)) ?? 0) / this.detections.length;
      sum += clue.kind === 'present' ? 1 : shared + 0.6 ** clue.text.length * (clue.kind === 'equals' ? 0.5 : 1);
    }
    return sum;
  }

  /** All of these hold together: the clues of any one will do. */
  private bestOf(all: Clues[]): Clues {
    let best: Clues = null;
    let least = Infinity;
    for (const clues of all) {
      if (clues === null) continue;
      if (this.counting) {
        for (const clue of clues) this.uses.set(idOf(clue), (this.uses.get(idOf(clue)) ?? 0) + 1);
      }
      const chance = this.chance(clues);
      if (chance < least) [best, least] = [clues, chance];
    }
    return best;
  }

  rule(detection: Detection): Clues {
    const conditions = ([] as string[]).concat(detection.condition);
    const clues = anyOf(conditions.map((c) => this.condition(parseCondition(c), detection)));
    return clues && clues.length > MAX_CLUES ? null : clues;
  }

  private condition(node: ConditionNode, detection: Detection): Clues {
    switch (node.type) {
      case 'selection': {
        const name = Object.prototype.hasOwnProperty.call(detection, node.name)
          ? node.name
          : resolveSelectionName(node.name, selectionNames(detection));
        return name === null ? null : this.selection(detection[name]);
      }
      case 'not':
        return null;
      case 'and':
        return this.bestOf(node.nodes.map((n) => this.condition(n, detection)));
      case 'or':
        return anyOf(node.nodes.map((n) => this.condition(n, detection)));
      case 'of': {
        const each = selectionsMatching(node.pattern, selectionNames(detection)).map((name) => this.selection(detection[name]));
        return node.count === null ? this.bestOf(each) : anyOf(each);
      }
    }
  }

  private selection(selection: unknown): Clues {
    if (Array.isArray(selection)) {
      const isMap = (item: unknown) => typeof item === 'object' && item !== null;
      const keywords = selection.filter((item) => !isMap(item));
      return anyOf([
        ...selection.filter(isMap).map((map) => this.selection(map)),
        ...(keywords.length > 0 ? [this.values('', keywords, parseFieldKey(''))] : []),
      ]);
    }
    if (typeof selection !== 'object' || selection === null) return null;
    return this.bestOf(
      Object.entries(selection).map(([name, pattern]) => {
        const key = parseFieldKey(name);
        return this.values(key.field, Array.isArray(pattern) ? pattern : [pattern], key);
      })
    );
  }

  private values(field: string, patterns: unknown[], key: ParsedKey): Clues {
    if (key.exists) return patterns[0] === true ? this.present(field) : null;
    const each = patterns.map((pattern) => this.value(field, pattern, key));
    return key.all ? this.bestOf(each) : anyOf(each);
  }

  private present(field: string): Clues {
    return field === '' ? null : [{ field, kind: 'present', text: '' }];
  }

  private value(field: string, pattern: unknown, key: ParsedKey): Clues {
    // "field: null" is about a field that is not there.
    if (pattern === null || pattern === undefined) return null;
    const { comparator, encodings, cased, windash } = key;
    if (comparator === 're') {
      const required = regexShape(splitInlineFlags(String(pattern)).pattern)?.required ?? [];
      return this.bestOf([this.present(field), ...required.map((texts) => anyOf(texts.map((t) => this.text(field, 'contains', t, false))))]);
    }
    if (comparator && comparator !== 'contains' && comparator !== 'startswith' && comparator !== 'endswith') {
      return this.present(field);
    }
    if (encodings.length > 0) {
      return anyOf(SigmaFieldMatcher.encode(String(pattern), key).map((form) => this.text(field, 'contains', form, cased)));
    }
    // Lower case first, as the matcher does, then the longest part without wildcards.
    const tokens = tokenize(cased ? String(pattern) : String(pattern).toLowerCase(), windash);
    let longest = '';
    let run = '';
    for (const token of tokens) {
      run = typeof token === 'string' ? run + token : '';
      if (run.length > longest.length) longest = run;
    }
    const plain = !comparator && field !== '' && tokens.every((t) => typeof t === 'string');
    return this.text(field, plain ? 'equals' : 'contains', longest, cased);
  }

  private text(field: string, kind: 'equals' | 'contains', text: string, cased: boolean): Clues {
    // Outside ASCII the lower case of a part can differ from that part of the lower case.
    if (cased && !isAscii(text)) return this.present(field);
    if (kind === 'contains' && text === '') return this.present(field);
    const lower = text.toLowerCase();
    return [{ field, kind, text: kind === 'contains' ? lower.slice(0, MAX_TEXT) : lower }];
  }
}

/** The clues about one field. */
class FieldClues {
  readonly present: number[] = [];
  private readonly equal = new Map<string, number[]>();
  private readonly contained = new Map<string, number[]>();
  private search?: TextSearch;
  private rulesOf: number[][] = [];
  /** The last event read, for fields reached under two names. */
  seen = 0;

  constructor(readonly field: string) {}

  add(clue: Clue, rule: number): void {
    if (clue.kind === 'present') {
      this.present.push(rule);
      return;
    }
    const map = clue.kind === 'equals' ? this.equal : this.contained;
    const rules = map.get(clue.text);
    if (rules) rules.push(rule);
    else map.set(clue.text, [rule]);
  }

  get searches(): boolean {
    return this.search !== undefined;
  }

  finish(): void {
    if (this.contained.size === 0) return;
    this.search = new TextSearch([...this.contained.keys()]);
    this.rulesOf = [...this.contained.values()];
    this.contained.clear();
  }

  read(texts: string[], mark: (rules: number[]) => void): void {
    mark(this.present);
    for (const text of texts) {
      const equal = this.equal.get(text);
      if (equal) mark(equal);
      this.search?.search(text, (id) => mark(this.rulesOf[id]));
    }
  }
}

export class CandidateIndex {
  private readonly always: number[] = [];
  private readonly anywhere = new FieldClues('');
  /** Under the name of a field and under the first part of its path. */
  private readonly byKey = new Map<string, FieldClues[]>();
  private readonly marked: Uint32Array;
  private event = 0;

  constructor(detections: readonly Detection[]) {
    this.marked = new Uint32Array(detections.length);
    const chooser = new Chooser(detections);
    const fields = new Map<string, FieldClues>();
    detections.forEach((detection, rule) => {
      const clues = chooser.rule(detection);
      if (clues === null) {
        this.always.push(rule);
        return;
      }
      for (const clue of new Map(clues.map((c) => [idOf(c), c])).values()) {
        let field = clue.field === '' ? this.anywhere : fields.get(clue.field);
        if (!field) fields.set(clue.field, (field = new FieldClues(clue.field)));
        field.add(clue, rule);
      }
    });
    this.anywhere.finish();
    for (const field of fields.values()) {
      field.finish();
      for (const key of new Set([field.field, field.field.split('.')[0]])) {
        const under = this.byKey.get(key);
        if (under) under.push(field);
        else this.byKey.set(key, [field]);
      }
    }
  }

  /** The marks hold 32 bits: start counting again before they run out. */
  private restart(): void {
    this.event = 0;
    this.marked.fill(0);
    for (const fields of this.byKey.values()) for (const field of fields) field.seen = 0;
  }

  /** Positions of the rules worth evaluating, in order. */
  candidates(event: Record<string, any>): number[] {
    if (this.event === LAST_EVENT) this.restart();
    const now = ++this.event;
    const { marked } = this;
    const budget = newBudget(Infinity);
    const found = this.always.slice();
    const mark = (rules: number[]) => {
      for (const rule of rules) {
        if (marked[rule] === now) continue;
        marked[rule] = now;
        found.push(rule);
      }
    };
    for (const key of Object.keys(event)) {
      const fields = this.byKey.get(key);
      if (!fields) continue;
      for (const field of fields) {
        if (field.seen === now) continue;
        field.seen = now;
        const texts = foldedFieldTexts(event, field.field, budget);
        if (texts) field.read(texts, mark);
      }
    }
    if (this.anywhere.searches) this.anywhere.read(foldedLogTexts(event), mark);
    return found.sort((a, b) => a - b);
  }
}
