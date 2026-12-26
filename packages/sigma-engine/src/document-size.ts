/**
 * Size of a document once it is written out. A few lines of YAML with aliases
 * can stand for megabytes, and everything that validates, copies or stores a
 * document works on the written out form.
 */
import yaml from 'js-yaml';
import { byteLength } from './portable.js';

const MAX_DEPTH = 32;
/**
 * A list or mapping is counted once for every level above it, so everything
 * read is allowed to add up to several times the document, within a cap.
 */
const LEVELS_COUNTED = 8;
const MAX_TOTAL_BYTES = 32 * 2 ** 20;

/** Bytes as JSON. Infinity past `stopAt` or when nested too deeply: it stops looking there. */
export function writtenOutBytes(value: unknown, stopAt: number): number {
  let bytes = 0;
  const walk = (node: unknown, depth: number): boolean => {
    if (depth > MAX_DEPTH) return false;
    if (typeof node === 'string') bytes += byteLength(node) + 3;
    else if (node === null || typeof node !== 'object' || node instanceof Date) bytes += 8;
    else if (Array.isArray(node)) {
      bytes += 2;
      for (const item of node) if (bytes > stopAt || !walk(item, depth + 1)) return false;
    } else {
      bytes += 2;
      for (const [key, item] of Object.entries(node)) {
        bytes += byteLength(key) + 4;
        if (bytes > stopAt || !walk(item, depth + 1)) return false;
      }
    }
    return bytes <= stopAt;
  };
  return walk(value, 0) ? bytes : Infinity;
}

export class DocumentTooLargeError extends Error {}

export interface YamlLimits {
  maxWrittenBytes: number;
  maxTextBytes?: number;
  schema?: yaml.Schema;
}

/**
 * yaml.load with a limit on the text and on what it stands for. The size is
 * followed while the document is read, because the parser itself writes out a
 * list used as a mapping key.
 */
export function loadYaml(text: string, limits: YamlLimits): unknown {
  const { maxTextBytes, maxWrittenBytes, schema } = limits;
  if (maxTextBytes !== undefined && byteLength(text) > maxTextBytes) {
    throw new DocumentTooLargeError(`The YAML is larger than ${sizeLabel(maxTextBytes)}`);
  }
  const tooLarge = () =>
    new DocumentTooLargeError(
      `The document is too large once its YAML aliases are written out: more than ${sizeLabel(maxWrittenBytes)}, or nested too deeply`,
    );

  // Each list and mapping is measured once, from the sizes of what it holds.
  const sizes = new WeakMap<object, number>();
  // Everything read so far. The parser can copy a list before what holds it is
  // closed, so one limit on each is not enough.
  let total = 0;
  const maxTotalBytes = Math.min(LEVELS_COUNTED * maxWrittenBytes, MAX_TOTAL_BYTES);
  const sizeOf = (node: unknown): number => {
    if (typeof node === 'string') return byteLength(node) + 3;
    if (node === null || typeof node !== 'object' || node instanceof Date) return 8;
    return sizes.get(node) ?? writtenOutBytes(node, maxWrittenBytes);
  };

  const document = yaml.load(text, {
    ...(schema ? { schema } : {}),
    listener: (event, state) => {
      const { kind, result } = state as unknown as { kind: string | null; result: unknown };
      if (event !== 'close' || result === null || typeof result !== 'object') return;
      // An alias closes with no kind. A list it points to can be written out
      // again where it stands, so it counts each time.
      if (kind !== 'sequence' && kind !== 'mapping') {
        if (Array.isArray(result) && (total += sizeOf(result)) > maxTotalBytes) throw tooLarge();
        return;
      }
      let bytes = 2;
      if (Array.isArray(result)) {
        for (const item of result) if ((bytes += sizeOf(item)) > maxWrittenBytes) break;
      } else {
        for (const [key, item] of Object.entries(result)) {
          if ((bytes += byteLength(key) + 4 + sizeOf(item)) > maxWrittenBytes) break;
        }
      }
      total += bytes;
      if (bytes > maxWrittenBytes || total > maxTotalBytes) throw tooLarge();
      sizes.set(result, bytes);
    },
  });

  // The depth, and the documents that are one single value.
  if (writtenOutBytes(document, maxWrittenBytes) > maxWrittenBytes) throw tooLarge();
  return document;
}

function sizeLabel(bytes: number): string {
  return bytes >= 2 ** 20 ? `${bytes / 2 ** 20} MB` : `${bytes / 1024} KB`;
}
