/**
 * How much a rule takes once it is written out. A few lines of YAML with aliases
 * can stand for megabytes, and the engine loads the rules of an organization for
 * every batch of logs.
 */

/** One rule. The largest SigmaHQ rule, a list of drivers, takes 233 KB. */
export const MAX_RULE_BYTES = 256 * 1024;
/** What the engine loads for the rules of one source, and for all those of an organization. */
export const MAX_SOURCE_BYTES = 16 * 2 ** 20;
export const MAX_ORGANIZATION_BYTES = 32 * 2 ** 20;
/** The text of all the rules of an organization, with its comments, which the engine does not load. */
export const MAX_ORGANIZATION_TEXT_BYTES = MAX_ORGANIZATION_BYTES;

const MAX_DEPTH = 32;

/** The parts of a rule the engine keeps in memory, whoever wrote them. */
export function loadedBytes(rule: {
  title?: unknown; description?: unknown; logsource?: unknown; detection?: unknown; tags?: unknown;
}): number {
  const { title, description, logsource, detection, tags } = rule;
  return writtenOutBytes([title ?? null, description ?? null, logsource ?? null, detection ?? null, tags ?? null], Infinity);
}

/** Bytes as JSON. Infinity past `stopAt` or when nested too deeply: it stops looking there. */
export function writtenOutBytes(value: unknown, stopAt: number = MAX_RULE_BYTES): number {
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
