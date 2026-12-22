/**
 * From the files of a source to the rules in them. Pure, and it runs in the
 * thread that read the source: thousands of YAML files would hold up the
 * process that evaluates everybody's logs.
 */

import { createHash } from 'node:crypto';
import yaml from 'js-yaml';
import { isReservedPackSigmaId, SigmaParser } from '../parser.js';
import type { SigmaRule } from '../types.js';

export type RawFile = { path: string; content: Uint8Array } | { path: string; problem: string };

/** One rule of the source. A file may hold several, told apart by their position. */
export interface SourceRule {
  path: string;
  position: number;
  /** The Sigma id the rule declares. */
  sigmaId: string | null;
  title: string;
  /** Git's own id of the text, which is the blob id when the file holds one rule. */
  hash: string;
  yaml: string;
  level: string | null;
  tags: string[];
  description: string | null;
}

/** A rule, or a whole file (position null), that cannot be used. */
export interface InvalidRule {
  path: string;
  position: number | null;
  sigmaId: string | null;
  title: string | null;
  message: string;
}

export interface SourceRules {
  rules: SourceRule[];
  invalid: InvalidRule[];
  /** Files with YAML that is not a Sigma rule. */
  otherFiles: string[];
}

/** The path is part of an index, which has a limit on what it stores. */
const MAX_PATH_BYTES = 1000;
const MAX_MESSAGE = 500;
/**
 * Aliases can make a few lines stand for billions of values, and every value of
 * a rule is compared with every log. The largest SigmaHQ rule has 4,500 values
 * and 19 regular expressions.
 */
const MAX_VALUES = 20_000;
const MAX_REGEXES = 500;
const MAX_TEXT = 4 * 2 ** 20;
const MAX_DEPTH = 64;

export function textHash(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

export function readRuleFiles(files: RawFile[], maxRules: number = Infinity): SourceRules & { tooMany: boolean } {
  const result = { rules: [] as SourceRule[], invalid: [] as InvalidRule[], otherFiles: [] as string[], tooMany: false };
  const seen = new Set<string>();
  for (const file of files) {
    const refuse = (message: string) =>
      result.invalid.push({ path: file.path.slice(0, MAX_PATH_BYTES), position: null, sigmaId: null, title: null, message });
    if (Buffer.byteLength(file.path) > MAX_PATH_BYTES || /[\0\uFFFD]/.test(file.path)) {
      refuse('The name of the file is too long or not valid text');
      continue;
    }
    if (seen.has(file.path)) continue;
    seen.add(file.path);
    if ('problem' in file) {
      refuse(file.problem);
      continue;
    }
    const text = decodeText(file.content);
    if (text === null) {
      refuse('It is not UTF-8 or UTF-16 text');
      continue;
    }
    const found = readDocuments(file.path, text);
    if (found.rules.length === 0 && found.invalid.length === 0) result.otherFiles.push(file.path);
    result.rules.push(...found.rules);
    result.invalid.push(...found.invalid);
    if (result.rules.length > maxRules) return { ...result, tooMany: true };
  }
  return result;
}

/** UTF-8, or UTF-16 with its mark. Null for anything else, NUL characters included. */
export function decodeText(content: Uint8Array): string | null {
  const encoding =
    content[0] === 0xff && content[1] === 0xfe ? 'utf-16le' : content[0] === 0xfe && content[1] === 0xff ? 'utf-16be' : 'utf-8';
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(content);
    return text.includes('\0') ? null : text;
  } catch {
    return null;
  }
}

/**
 * The documents of a YAML file, as they are written. A line that starts with
 * three dashes always separates documents: inside a value it would be indented.
 */
export function splitDocuments(text: string): string[] {
  const documents: string[] = [];
  let current = '';
  let separatorAfterContent = false;
  const close = () => {
    const meaningful = current.split('\n').some((line) => line.trim() !== '' && !/^(\s*#|%)/.test(line));
    if (meaningful) documents.push(current);
    current = '';
  };
  for (const line of text.split(/(?<=\n)/)) {
    if (!/^(---|\.\.\.)(\s|$)/.test(line)) {
      current += line;
      continue;
    }
    close();
    if (documents.length > 0) separatorAfterContent = true;
    const rest = line.slice(3).trimStart();
    if (rest && !rest.startsWith('#')) current = rest;
  }
  close();
  // The common file, one rule and maybe a leading ---, keeps its exact text.
  return documents.length === 1 && !separatorAfterContent ? [text] : documents;
}

function readDocuments(path: string, text: string): Pick<SourceRules, 'rules' | 'invalid'> {
  const rules: SourceRule[] = [];
  const invalid: InvalidRule[] = [];
  for (const [position, document] of splitDocuments(text).entries()) {
    let raw: unknown;
    try {
      raw = yaml.load(document);
    } catch (error) {
      invalid.push({ path, position, sigmaId: null, title: null, message: yamlMessage(error) });
      continue;
    }
    if (!looksLikeRule(raw)) continue;
    const sigmaId = typeof raw.id === 'string' && raw.id.trim() ? raw.id.trim() : null;
    const title = typeof raw.title === 'string' ? raw.title.slice(0, 300) : null;
    const message = problemOf(raw, sigmaId);
    if (message) {
      invalid.push({ path, position, sigmaId, title, message: message.slice(0, MAX_MESSAGE) });
      continue;
    }
    rules.push({
      path,
      position,
      sigmaId,
      title: raw.title,
      hash: textHash(document),
      yaml: document,
      level: raw.level ?? null,
      tags: Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === 'string') : [],
      description: typeof raw.description === 'string' ? raw.description.slice(0, 1000) : null,
    });
  }
  return { rules, invalid };
}

/** Repositories hold other YAML too: pipelines, compose files, settings. */
function looksLikeRule(value: unknown): value is SigmaRule & Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const doc = value as Record<string, unknown>;
  return 'detection' in doc || 'logsource' in doc || ('title' in doc && ('correlation' in doc || 'filter' in doc));
}

function problemOf(raw: SigmaRule & Record<string, unknown>, sigmaId: string | null): string | null {
  const unsafe = unsafeValue(raw);
  if (unsafe) return unsafe;
  if ('action' in raw) return 'Sigma rule collections (action: global) are not supported';
  const { errors } = SigmaParser.validate(raw);
  if (errors.length > 0) return errors.join('. ');
  if (raw.id !== undefined && raw.id !== null && (sigmaId === null || sigmaId.length > 200)) return 'Invalid "id" field';
  if (raw.title.length > 500) return 'The title is longer than 500 characters';
  if (Array.isArray(raw.tags) && raw.tags.some((t) => typeof t !== 'string' || t.length > 200)) return 'Invalid "tags" field';
  if (raw.tags !== undefined && raw.tags !== null && !Array.isArray(raw.tags)) return 'Invalid "tags" field';
  if (isReservedPackSigmaId(sigmaId)) return 'Ids that start with "pack-" are reserved for detection packs';
  return null;
}

/** What the database cannot store, or what would grow out of measure once written out. */
function unsafeValue(root: unknown): string | null {
  let values = 0;
  let regexes = 0;
  let characters = 0;
  let problem: string | null = null;
  const text = (value: string) => {
    characters += value.length;
    if (value.includes('\0') || /[\uD800-\uDFFF]/u.test(value)) problem = 'It holds characters that cannot be stored';
  };
  const visit = (value: unknown, depth: number, regex = false): void => {
    if (problem) return;
    if (regex && typeof value !== 'object' && ++regexes > MAX_REGEXES) {
      problem = `It has more than ${MAX_REGEXES} regular expressions`;
      return;
    }
    if (++values > MAX_VALUES || characters > MAX_TEXT || depth > MAX_DEPTH) {
      problem = 'It is too large or too deeply nested';
      return;
    }
    if (typeof value === 'string') text(value);
    else if (Array.isArray(value)) for (const item of value) visit(item, depth + 1, regex);
    else if (typeof value === 'object' && value !== null && !(value instanceof Date)) {
      for (const [key, item] of Object.entries(value)) {
        text(key);
        visit(item, depth + 1, /\|re(\||$)/.test(key));
      }
    }
  };
  visit(root, 0);
  return problem;
}

function yamlMessage(error: unknown): string {
  const { reason, mark } = error as { reason?: string; mark?: { line?: number } };
  const line = typeof mark?.line === 'number' ? ` at line ${mark.line + 1}` : '';
  return `It is not valid YAML${line}${reason ? `: ${reason}` : ''}`.slice(0, MAX_MESSAGE);
}
