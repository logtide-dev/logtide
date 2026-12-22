import { createHash } from 'node:crypto';

/**
 * A dedup key, or the event id made from it, that spells the group of a metric
 * alert ("service=checkout"). A group that is already a hash is left alone.
 */
const SPELLS_GROUP = /^(alert:[0-9a-f-]{36}):(?!(?:[0-9a-f]{64}(?::|$))|(?:trigger|resolve):[0-9a-f-]{36}$)(.+?)(:(?:trigger|resolve):[0-9a-f-]{36})?$/is;

/**
 * The same key without the values of the group. It is still one per group, so a
 * trigger and its resolve find each other whichever of the two is masked.
 */
export function maskedKey(key: string): string {
  return key.replace(
    SPELLS_GROUP,
    (_all, rule: string, group: string, end: string | undefined) =>
      `${rule}:${createHash('sha256').update(group).digest('hex')}${end ?? ''}`
  );
}
