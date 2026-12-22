/**
 * Stored ATT&CK identifiers read against the version in use, without rewriting
 * what detections and incidents hold.
 */

import { normalizeTactic, resolveAttack, techniqueAliases } from '@logtide/shared';

/** The `mitreTactics` and `mitreTechniques` of an API object. */
export function readAttack(
  techniques: string[] | null,
  tactics: string[] | null
): { mitreTechniques: string[] | null; mitreTactics: string[] | null } {
  const read = resolveAttack(techniques, tactics);
  return {
    mitreTechniques: read.techniques.length > 0 ? read.techniques : null,
    mitreTactics: read.tactics.length > 0 ? read.tactics : null,
  };
}

/** What a filter on one technique has to look for. */
export function techniqueFilter(raw: string): string[] {
  const ids = techniqueAliases(raw);
  return ids.length > 0 ? ids : [raw];
}

/** Every way a stored tactic may spell the same tactic. */
export function tacticSpellings(raw: string): string[] {
  const key = normalizeTactic(raw);
  if (!key) return [raw];
  const names = key === 'stealth' ? [key, 'defense-evasion'] : [key];
  return [...new Set([raw, ...names, ...names.map((n) => n.replace(/-/g, '_'))])];
}
