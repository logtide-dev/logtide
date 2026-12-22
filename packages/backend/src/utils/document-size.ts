/**
 * Size of a document once it is written out. A few lines of YAML with aliases
 * can stand for megabytes, and everything that validates, copies or stores a
 * document works on the written out form.
 */
import yaml from 'js-yaml';

const MAX_DEPTH = 32;

/** Bytes as JSON. Infinity past `stopAt` or when nested too deeply: it stops looking there. */
export function writtenOutBytes(value: unknown, stopAt: number): number {
  let bytes = 0;
  const walk = (node: unknown, depth: number): boolean => {
    if (depth > MAX_DEPTH) return false;
    if (typeof node === 'string') bytes += Buffer.byteLength(node) + 3;
    else if (node === null || typeof node !== 'object' || node instanceof Date) bytes += 8;
    else if (Array.isArray(node)) {
      bytes += 2;
      for (const item of node) if (bytes > stopAt || !walk(item, depth + 1)) return false;
    } else {
      bytes += 2;
      for (const [key, item] of Object.entries(node)) {
        bytes += Buffer.byteLength(key) + 4;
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
  if (maxTextBytes !== undefined && Buffer.byteLength(text) > maxTextBytes) {
    throw new DocumentTooLargeError(`The YAML is larger than ${sizeLabel(maxTextBytes)}`);
  }
  const tooLarge = () =>
    new DocumentTooLargeError(
      `The document is too large once its YAML aliases are written out: more than ${sizeLabel(maxWrittenBytes)}, or nested too deeply`,
    );

  // Each list and mapping is measured once, from the sizes of what it holds.
  const sizes = new WeakMap<object, number>();
  const sizeOf = (node: unknown): number => {
    if (typeof node === 'string') return Buffer.byteLength(node) + 3;
    if (node === null || typeof node !== 'object' || node instanceof Date) return 8;
    return sizes.get(node) ?? writtenOutBytes(node, maxWrittenBytes);
  };

  const document = yaml.load(text, {
    ...(schema ? { schema } : {}),
    listener: (event, state) => {
      // An alias closes with no kind: what it points to is measured already.
      const { kind, result } = state as unknown as { kind: string | null; result: unknown };
      if (event !== 'close' || (kind !== 'sequence' && kind !== 'mapping')) return;
      if (result === null || typeof result !== 'object') return;
      let bytes = 2;
      if (Array.isArray(result)) {
        for (const item of result) if ((bytes += sizeOf(item)) > maxWrittenBytes) break;
      } else {
        for (const [key, item] of Object.entries(result)) {
          if ((bytes += Buffer.byteLength(key) + 4 + sizeOf(item)) > maxWrittenBytes) break;
        }
      }
      if (bytes > maxWrittenBytes) throw tooLarge();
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
