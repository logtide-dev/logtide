/**
 * Which fields a log must have for each way a rule can match. An indication:
 * only presence is looked at, never values, and filters ("not") ask nothing.
 */

import {
  type ConditionNode,
  parseCondition,
  parseFieldKey,
  resolveSelectionName,
  selectionNames,
  selectionsMatching,
} from '@logtide/sigma-engine/internals';

/** Past this many alternatives a rule is described by what they all share. */
const MAX_BRANCHES = 64;

type Branches = string[][];

/** Drop duplicates and alternatives that ask for more than another one. */
function prune(branches: Branches): Branches {
  const sorted = branches.map((b) => [...new Set(b)]).sort((a, b) => a.length - b.length);
  const kept: Set<string>[] = [];
  for (const branch of sorted) {
    if (!kept.some((k) => [...k].every((f) => branch.includes(f)))) kept.push(new Set(branch));
  }
  if (kept.length <= MAX_BRANCHES) return kept.map((k) => [...k]);
  return [[...kept[0]].filter((f) => kept.every((k) => k.has(f)))];
}

const either = (parts: Branches[]): Branches => prune(parts.flat());
const both = (parts: Branches[]): Branches =>
  parts.reduce<Branches>((all, part) => prune(all.flatMap((a) => part.map((b) => [...a, ...b]))), [[]]);

function selectionBranches(selection: unknown): Branches {
  if (Array.isArray(selection)) {
    return either(selection.map((item) => (typeof item === 'object' && item !== null ? selectionBranches(item) : [[]])));
  }
  if (typeof selection !== 'object' || selection === null) return [[]];
  const fields: string[] = [];
  for (const [name, value] of Object.entries(selection)) {
    const key = parseFieldKey(name);
    if (key.field === '' || value === null) continue;
    if (key.exists && value !== true) continue;
    fields.push(key.field);
    // With several names, any of them will do unless |all asks for each.
    const names = ([] as unknown[]).concat(value).map(String);
    if (key.fieldRef && (key.all || names.length === 1)) fields.push(...names);
  }
  return [fields];
}

export function requiredBranches(detection: Record<string, unknown>): Branches {
  const names = selectionNames(detection);
  const of = (name: string) => selectionBranches(detection[name]);

  const walk = (node: ConditionNode): Branches => {
    switch (node.type) {
      case 'selection': {
        const name = resolveSelectionName(node.name, names);
        return name === null ? [[]] : of(name);
      }
      case 'not':
        return [[]];
      case 'and':
        return both(node.nodes.map(walk));
      case 'or':
        return either(node.nodes.map(walk));
      case 'of': {
        const parts = selectionsMatching(node.pattern, names).map(of);
        // "N of" with N above one is rare: asking for one is the optimistic reading.
        return node.count === null ? both(parts) : either(parts);
      }
    }
  };

  const conditions = ([] as unknown[]).concat(detection.condition ?? []).filter((c): c is string => typeof c === 'string');
  return either(conditions.map((c) => walk(parseCondition(c))));
}

/** Every field name a detection reads, filters included. */
export function ruleFields(detection: Record<string, unknown>): Set<string> {
  const fields = new Set<string>();
  for (const name of selectionNames(detection)) {
    for (const item of ([] as unknown[]).concat(detection[name])) {
      if (typeof item !== 'object' || item === null) continue;
      for (const [key, value] of Object.entries(item)) {
        const { field, fieldRef } = parseFieldKey(key);
        if (field !== '') fields.add(field);
        if (fieldRef) for (const name of ([] as unknown[]).concat(value)) fields.add(String(name));
      }
    }
  }
  return fields;
}
