/**
 * How much a rule takes once it is written out. A few lines of YAML with aliases
 * can stand for megabytes, and the engine loads the rules of an organization for
 * every batch of logs.
 */

import { writtenOutBytes } from '../../utils/document-size.js';

/** One rule. The largest SigmaHQ rule, a list of drivers, takes 233 KB. */
export const MAX_RULE_BYTES = 256 * 1024;
/** What the engine loads for the rules of one source, and for all those of an organization. */
export const MAX_SOURCE_BYTES = 16 * 2 ** 20;
export const MAX_ORGANIZATION_BYTES = 32 * 2 ** 20;
/** The text of all the rules of an organization, with its comments, which the engine does not load. */
export const MAX_ORGANIZATION_TEXT_BYTES = MAX_ORGANIZATION_BYTES;

/** The parts of a rule the engine keeps in memory, whoever wrote them. */
export function loadedBytes(rule: {
  title?: unknown; description?: unknown; logsource?: unknown; detection?: unknown; tags?: unknown;
}): number {
  const { title, description, logsource, detection, tags } = rule;
  return writtenOutBytes([title ?? null, description ?? null, logsource ?? null, detection ?? null, tags ?? null], Infinity);
}
