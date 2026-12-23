/**
 * Reading MITRE ATT&CK identifiers against the version LogTide ships.
 *
 * Detections and rules keep what was written when they were created. Names and
 * tactics are always taken from the technique when they are read, so a new
 * ATT&CK version needs no rewrite of stored data.
 */

import {
  ATTACK_PLATFORMS,
  ATTACK_REPLACED,
  ATTACK_RETIRED,
  ATTACK_TACTICS,
  ATTACK_TECHNIQUE_DATA,
} from './data.js';

export { ATTACK_NOTICE, ATTACK_PLATFORMS, ATTACK_TACTICS, ATTACK_VERSION } from './data.js';

export interface AttackTechnique {
  id: string;
  name: string;
  /** Tactic keys, in matrix order. */
  tactics: readonly string[];
  platforms: readonly string[];
  parentId: string | null;
}

export const ATTACK_TECHNIQUES: ReadonlyMap<string, AttackTechnique> = new Map(
  Object.entries(ATTACK_TECHNIQUE_DATA).map(([id, [name, tactics, platforms]]) => [
    id,
    {
      id,
      name,
      tactics,
      platforms: platforms.map((i) => ATTACK_PLATFORMS[i]),
      parentId: id.includes('.') ? id.split('.')[0] : null,
    },
  ])
);

const TECHNIQUE_ID = /^T\d{4}(\.\d{3})?$/;
const TECHNIQUE_TAG = /^attack\.(t\d{4}(\.\d{3})?)$/i;

/**
 * The identifier in use today, or null when the text is not a technique
 * identifier at all. An unknown or retired one is returned as it is.
 */
export function canonicalTechniqueId(raw: string): string | null {
  const id = raw.trim().toUpperCase();
  if (!TECHNIQUE_ID.test(id)) return null;
  return ATTACK_REPLACED[id] ?? id;
}

/** The technique an identifier means today; null when ATT&CK no longer has it. */
export function attackTechnique(raw: string): AttackTechnique | null {
  const id = canonicalTechniqueId(raw);
  return id ? (ATTACK_TECHNIQUES.get(id) ?? null) : null;
}

/** The name to show, also for a retired technique. */
export function attackTechniqueName(raw: string): string | null {
  const id = canonicalTechniqueId(raw);
  if (!id) return null;
  return ATTACK_TECHNIQUES.get(id)?.name ?? ATTACK_RETIRED[id] ?? null;
}

let aliases: Map<string, string[]> | null = null;

/** Every identifier stored data may use for this technique, itself included. */
export function techniqueAliases(raw: string): string[] {
  const id = canonicalTechniqueId(raw);
  if (!id) return [];
  if (!aliases) {
    aliases = new Map();
    for (const [old, next] of Object.entries(ATTACK_REPLACED)) {
      const list = aliases.get(next);
      if (list) list.push(old);
      else aliases.set(next, [old]);
    }
  }
  return [id, ...(aliases.get(id) ?? [])];
}

/** The technique identifiers of Sigma tags (`attack.t1059.001`), translated, without repeats. */
export function techniqueIdsFromTags(tags: readonly string[] | null | undefined): string[] {
  const ids = new Set<string>();
  for (const tag of tags ?? []) {
    const match = TECHNIQUE_TAG.exec(tag.trim());
    const id = match && canonicalTechniqueId(match[1]);
    if (id) ids.add(id);
  }
  return [...ids];
}

/**
 * The key of a tactic written as a name (with `-` or `_`) or as TA0000. Defense
 * Evasion was split; its identifier TA0005 went to Stealth, and so does it here.
 */
export function normalizeTactic(raw: string): string | null {
  const text = raw.trim().toLowerCase().replace(/[_ ]/g, '-');
  const key = text === 'defense-evasion' ? 'stealth' : text;
  const found = ATTACK_TACTICS.find((t) => t.key === key || t.id.toLowerCase() === key);
  return found?.key ?? null;
}

const order = new Map(ATTACK_TACTICS.map((t, i) => [t.key, i]));

/**
 * Stored techniques and tactics as they read today. A technique that is not an
 * identifier at all is left as it was written: reading never loses it.
 */
export function resolveAttack(
  techniques: readonly string[] | null | undefined,
  tactics: readonly string[] | null | undefined
): { techniques: string[]; tactics: string[] } {
  const ids = [...new Set((techniques ?? []).map((raw) => canonicalTechniqueId(raw) ?? raw))];
  const fromTechniques = new Set(ids.flatMap((id) => ATTACK_TECHNIQUES.get(id)?.tactics ?? []));
  const stored = (tactics ?? []).map(normalizeTactic).filter((key): key is string => !!key);

  // With every technique known, they alone say the tactics: what was stored
  // next to them may name a tactic that no longer holds that technique.
  const complete = ids.length > 0 && ids.every((id) => ATTACK_TECHNIQUES.has(id));
  const all = new Set(complete ? fromTechniques : [...fromTechniques, ...stored]);
  return { techniques: ids, tactics: [...all].sort((a, b) => order.get(a)! - order.get(b)!) };
}
