// The "Show logs" search of a pattern: its fixed text in order, as a regex of
// the query language (anchored where the examples allow), or as a plain text
// search when no accepted regex finds the examples.

import { parseLogRegex, quoteFieldValue } from '@logtide/shared';
import { engineRegexProblem, toJs, type EngineType } from '@logtide/reservoir';
import { PLACEHOLDERS, renderParts } from './normalize.js';

/** Characters of one fixed part and of the whole regex: short patterns are cheap on every engine. */
const PART_CHARS = 40;
const REGEX_CHARS = 120;

export interface PatternSearchInput {
  service: string;
  words: string[];
  seps: string[];
  /** The lines of the pattern as sampled. */
  lines: string[];
  /** True when every line is a whole message. */
  complete: boolean;
  /** Whether `matcher` finds a sampled log of the service that is not of this pattern. */
  findsOther: (matcher: RegExp) => boolean;
  engine: EngineType;
}

export interface PatternSearch {
  regex: string;
  query: string | null;
  approximate: boolean;
}

interface Part {
  text: string;
  /** At the start, or the end, of the line. */
  head: boolean;
  tail: boolean;
}

/** The fixed stretches of the pattern, between its variable words. */
function fixedParts(words: string[], seps: string[]): Part[] {
  const template = words.map((word, i) => seps[i] + word).join('') + seps[words.length];
  const pieces = template.split(PLACEHOLDERS);
  return pieces
    .map((text, i) => ({ text, head: i === 0, tail: i === pieces.length - 1 }))
    .filter((part) => part.text.trim() !== '');
}

const escape = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&').replace(/\t/g, '\\t');
const letters = (text: string): number => (text.match(/[\p{L}\p{N}]/gu) ?? []).length;
const clip = (text: string): string => Array.from(text).slice(0, PART_CHARS).join('');

function write(parts: Part[], anchored: boolean, complete: boolean): string {
  const first = parts[0];
  const last = parts[parts.length - 1];
  const body = parts.map((part) => escape(clip(part.text))).join('.*');
  const start = anchored && first.head ? '^' : '';
  const end = anchored && complete && last.tail && clip(last.text) === last.text ? '$' : '';
  return start + body + end;
}

/** Regexes to try, most precise first. */
function candidates(parts: Part[], complete: boolean): string[] {
  let kept = parts;
  // Too long: drop the parts that say least, keeping their order.
  while (kept.length > 1 && write(kept, true, complete).length > REGEX_CHARS) {
    const least = kept.reduce((a, b) => (letters(clip(b.text)) < letters(clip(a.text)) ? b : a));
    kept = kept.filter((part) => part !== least);
  }
  const best = [...kept].sort((a, b) => letters(clip(b.text)) - letters(clip(a.text)));
  const pick = (n: number): Part[] => kept.filter((part) => best.slice(0, n).includes(part));
  return [
    write(kept, true, complete),
    write(kept, true, false),
    write(kept, false, false),
    write(pick(2), false, false),
    write(pick(1), false, false),
  ];
}

const inQuery = (service: string, term: string): string => `service:${quoteFieldValue(service)} ${term}`;

export function buildPatternSearch(
  input: PatternSearchInput,
  problemOf: typeof engineRegexProblem = engineRegexProblem,
): PatternSearch {
  const { service, lines, findsOther, engine, complete } = input;
  const parts = fixedParts(input.words, input.seps);
  if (!parts.some((part) => letters(part.text) > 0)) return { regex: '', query: null, approximate: true };

  for (const source of candidates(parts, complete)) {
    if (!/[\p{L}\p{N}]/u.test(source)) continue;
    const parsed = parseLogRegex(source, false);
    if (!parsed.ok || problemOf(engine, [parsed.regex]) !== null) continue;
    const matcher = new RegExp(toJs(parsed.regex));
    if (!lines.every((line) => matcher.test(line))) continue;
    return {
      regex: source,
      // Inside ~("...") the query language reads only \" itself.
      query: inQuery(service, `~("${source.replace(/"/g, '\\"')}")`),
      approximate: findsOther(matcher),
    };
  }

  const phrase = parts.map((part) => clip(part.text)).sort((a, b) => letters(b) - letters(a))[0];
  if (letters(phrase) < 3 || !lines.every((line) => line.toLowerCase().includes(phrase.toLowerCase()))) {
    return { regex: '', query: null, approximate: true };
  }
  return { regex: '', query: inQuery(service, `"${phrase.replace(/[\\"]/g, '\\$&')}"`), approximate: true };
}

export const templateOf = (words: string[], seps: string[]): string =>
  words.map((word, i) => seps[i] + renderParts(word)).join('') + seps[words.length];
