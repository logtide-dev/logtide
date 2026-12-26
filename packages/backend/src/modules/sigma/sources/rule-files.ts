/**
 * From the files of a source to the rules in them. Pure, and it runs in the
 * thread that read the source: thousands of YAML files would hold up the
 * process that evaluates everybody's logs.
 */

import { createHash } from 'node:crypto';
import { isTooLarge, SigmaParser } from '@logtide/sigma-engine/internals';
import { isReservedPackSigmaId } from '../pack-ids.js';
import { DocumentTooLargeError, loadYaml, writtenOutBytes } from '../../../utils/document-size.js';
import { loadedBytes, MAX_RULE_BYTES, MAX_SOURCE_BYTES } from '../rule-size.js';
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
  /** What the engine loads of it, written out. */
  bytes: number;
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
  /** The first ones: a file can hold tens of thousands. */
  invalid: InvalidRule[];
  /** How many are not listed. */
  invalidMore: number;
  /** Every file with something that cannot be used, listed above or not. Their rules are never taken for removed. */
  unreadable: string[];
  /** Files with YAML that is not a Sigma rule. */
  otherFiles: string[];
}

/** The path is part of an index, which has a limit on what it stores. */
const MAX_PATH_BYTES = 1000;
const MAX_MESSAGE = 500;
/** Documents of one file, rules or not. */
const MAX_DOCUMENTS = 1000;
const LISTED_PER_FILE = 20;
const LISTED_IN_ALL = 300;

export function textHash(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

export function readRuleFiles(
  files: RawFile[],
  maxRules: number = Infinity
): SourceRules & { tooMuch: 'rules' | 'bytes' | null } {
  const result: SourceRules & { tooMuch: 'rules' | 'bytes' | null } = {
    rules: [], invalid: [], invalidMore: 0, unreadable: [], otherFiles: [], tooMuch: null,
  };
  const seen = new Set<string>();
  let bytes = 0;
  for (const file of files) {
    const path = file.path.slice(0, MAX_PATH_BYTES);
    if (seen.has(path)) continue;
    seen.add(path);
    const found = readFile(path, file);
    if (found.invalid > 0) {
      result.unreadable.push(path);
      const listed = found.listed.slice(0, Math.max(0, LISTED_IN_ALL - result.invalid.length));
      result.invalid.push(...listed);
      result.invalidMore += found.invalid - listed.length;
    } else if (found.rules.length === 0) {
      result.otherFiles.push(path);
    }
    for (const rule of found.rules) {
      result.rules.push(rule);
      bytes += rule.bytes;
    }
    if (result.rules.length > maxRules) return { ...result, tooMuch: 'rules' };
    if (bytes > MAX_SOURCE_BYTES) return { ...result, tooMuch: 'bytes' };
  }
  return result;
}

interface FileContent {
  rules: SourceRule[];
  /** How many of its documents cannot be used; the first of them are listed. */
  invalid: number;
  listed: InvalidRule[];
}

function readFile(path: string, file: RawFile): FileContent {
  const refused = (message: string): FileContent => ({
    rules: [], invalid: 1, listed: [{ path, position: null, sigmaId: null, title: null, message }],
  });
  if (Buffer.byteLength(file.path) > MAX_PATH_BYTES || /[\0\uFFFD]/.test(file.path)) {
    return refused('The name of the file is too long or not valid text');
  }
  if ('problem' in file) return refused(file.problem);
  const text = decodeText(file.content);
  if (text === null) return refused('It is not UTF-8 or UTF-16 text');
  const documents = splitDocuments(text);
  if (documents.length > MAX_DOCUMENTS) return refused(`It holds more than ${MAX_DOCUMENTS.toLocaleString('en')} documents`);
  return readDocuments(path, documents);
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
    if (documents.length > MAX_DOCUMENTS) return;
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

const TOO_LARGE = `It is too large once its YAML aliases are written out: more than ${MAX_RULE_BYTES / 1024} KB, or nested too deeply`;

function readDocuments(path: string, documents: string[]): FileContent {
  const found: FileContent = { rules: [], invalid: 0, listed: [] };
  const refuse = (position: number, sigmaId: string | null, title: string | null, message: string) => {
    found.invalid++;
    if (found.listed.length < LISTED_PER_FILE) {
      found.listed.push({ path, position, sigmaId, title, message: message.slice(0, MAX_MESSAGE) });
    }
  };
  for (const [position, document] of documents.entries()) {
    let raw: unknown;
    try {
      // Not the limit of one rule: repositories hold other YAML too, which is skipped.
      raw = loadYaml(document, { maxWrittenBytes: MAX_SOURCE_BYTES });
    } catch (error) {
      refuse(position, null, null, error instanceof DocumentTooLargeError ? TOO_LARGE : yamlMessage(error));
      continue;
    }
    if (!looksLikeRule(raw)) continue;
    const sigmaId = idOf(raw.id);
    const title = typeof raw.title === 'string' ? raw.title.slice(0, 300) : null;
    const message = problemOf(raw, sigmaId);
    if (message) {
      refuse(position, sigmaId, title, message);
      continue;
    }
    found.rules.push({
      path,
      position,
      sigmaId,
      title: raw.title,
      hash: textHash(document),
      yaml: document,
      level: raw.level ?? null,
      tags: Array.isArray(raw.tags) ? raw.tags.filter((t): t is string => typeof t === 'string') : [],
      description: typeof raw.description === 'string' ? raw.description.slice(0, 1000) : null,
      bytes: loadedBytes(raw),
    });
  }
  return found;
}

/** Some repositories number their rules, and YAML reads those ids as numbers. */
function idOf(id: unknown): string | null {
  const text = typeof id === 'string' || Number.isSafeInteger(id) ? String(id).trim() : '';
  return text || null;
}

/** Repositories hold other YAML too: pipelines, compose files, settings. */
function looksLikeRule(value: unknown): value is SigmaRule & Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const doc = value as Record<string, unknown>;
  return 'detection' in doc || 'logsource' in doc || ('title' in doc && ('correlation' in doc || 'filter' in doc));
}

function problemOf(raw: SigmaRule & Record<string, unknown>, sigmaId: string | null): string | null {
  // The same limit as for a rule written in the editor or sent to the API.
  if (writtenOutBytes(raw, MAX_RULE_BYTES) > MAX_RULE_BYTES) {
    return TOO_LARGE;
  }
  if (holdsUnstorableText(raw)) return 'It holds characters that cannot be stored';
  if (isTooLarge(raw.detection)) return 'It has too many selections, values or regular expressions';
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

/** What the database cannot store. Looked for once the size is known to be small. */
function holdsUnstorableText(value: unknown): boolean {
  if (typeof value === 'string') return value.includes('\0') || /[\uD800-\uDFFF]/u.test(value);
  if (typeof value !== 'object' || value === null || value instanceof Date) return false;
  return Object.entries(value).some(([key, item]) => holdsUnstorableText(key) || holdsUnstorableText(item));
}

function yamlMessage(error: unknown): string {
  const { reason, mark } = error as { reason?: string; mark?: { line?: number } };
  const line = typeof mark?.line === 'number' ? ` at line ${mark.line + 1}` : '';
  return `It is not valid YAML${line}${reason ? `: ${reason}` : ''}`.slice(0, MAX_MESSAGE);
}
