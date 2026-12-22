/**
 * What the upgrade to the checked engine means for one stored rule. Pure, so
 * that the background pass (support-recheck.ts) and the engine, which meets
 * rules the pass has not reached yet, decide the same way.
 */

import { checkRuleSupport, SUPPORT_VERSION, type SupportResult } from './support-check.js';
import { parseFieldKey } from './modifiers.js';
import { selectionNames } from './condition-parser.js';
import { splitInlineFlags } from './regex-source.js';
import { isReservedPackSigmaId } from './parser.js';
import type { ParsedSigmaRule } from './types.js';

/** How long a rule whose result may have changed stays quiet. */
export const UPGRADE_QUIET_MS = 24 * 60 * 60 * 1000;

export interface StoredRuleRow {
  id?: string;
  sigma_id?: string | null;
  sigmahq_path?: string | null;
  repository_id?: string | null;
  logsource: unknown;
  detection: unknown;
  raw_yaml?: string | null;
  conversion_status?: string | null;
}

export interface RuleUpgradePlan {
  detection: Record<string, any>;
  /** New rule text, only when it had to change. */
  rawYaml: string | null;
  support: SupportResult;
  /** Why the rule may answer differently than before. */
  changes: string[];
  /** The rule must not open incidents or notify for a while. */
  quiet: boolean;
}

export function isStale(row: { support_version?: number | null }): boolean {
  return row.support_version === null || row.support_version === undefined || row.support_version < SUPPORT_VERSION;
}

export function planRuleUpgrade(row: StoredRuleRow): RuleUpgradePlan {
  const custom = !row.sigmahq_path && !row.repository_id && !isReservedPackSigmaId(row.sigma_id);
  const original = (row.detection ?? {}) as Record<string, any>;
  const detection = custom ? keepOldBehaviour(original) : original;
  const rewritten = detection !== original;

  const support = checkRuleSupport({
    id: row.id ?? '',
    title: '',
    level: 'medium',
    status: 'stable',
    logsource: row.logsource as ParsedSigmaRule['logsource'],
    detection: detection as ParsedSigmaRule['detection'],
  });
  const changes = resultChanges(detection);
  const evaluatedBefore = row.conversion_status === 'success' || row.conversion_status === 'partial';
  if (!evaluatedBefore) changes.push('not evaluated before');

  return {
    // The stored value itself when nothing had to change, however broken it is.
    detection: rewritten ? detection : (row.detection as Record<string, any>),
    rawYaml: rewritten && row.raw_yaml ? rewriteYaml(row.raw_yaml) : null,
    support,
    changes,
    quiet: !support.supported || changes.length > 0,
  };
}

/**
 * Rules people wrote against the old engine matched |re without caring about
 * capitals, and |base64 anywhere in the value. The specification says
 * otherwise, so those rules now say what they did.
 */
function keepOldBehaviour(detection: Record<string, any>): Record<string, any> {
  let changed = false;
  const fixKey = (key: string): string => {
    const [field, ...modifiers] = key.split('|');
    if (modifiers.includes('re') && !modifiers.includes('i')) {
      modifiers.splice(modifiers.indexOf('re') + 1, 0, 'i');
    }
    const encoded = modifiers.some((m) => m === 'base64' || m === 'base64offset');
    if (encoded && !modifiers.some((m) => ['contains', 'startswith', 'endswith'].includes(m))) {
      modifiers.push('contains');
    }
    return [field, ...modifiers].join('|');
  };
  const fixMap = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(fixMap);
    if (typeof value !== 'object' || value === null) return value;
    return Object.fromEntries(
      Object.entries(value).map(([key, v]) => {
        const next = fixKey(key);
        if (next === key || next in value) return [key, v];
        changed = true;
        return [next, v];
      })
    );
  };

  const result = Object.fromEntries(
    Object.entries(detection).map(([name, value]) => [
      name,
      name === 'condition' || name === 'timeframe' ? value : fixMap(value),
    ])
  );
  return changed ? result : detection;
}

/** The same rewrite on the rule text, key by key. */
function rewriteYaml(yaml: string): string {
  return yaml.replace(/^([ \t-]*['"]?[^\s'":#|]*)((?:\|[a-z0-9]+)+)(['"]?[ \t]*:)/gim, (_line, start, chain, end) => {
    const modifiers: string[] = chain.slice(1).split('|');
    if (modifiers.includes('re') && !modifiers.includes('i')) modifiers.splice(modifiers.indexOf('re') + 1, 0, 'i');
    const encoded = modifiers.some((m) => m === 'base64' || m === 'base64offset');
    if (encoded && !modifiers.some((m) => ['contains', 'startswith', 'endswith'].includes(m))) {
      modifiers.push('contains');
    }
    return `${start}|${modifiers.join('|')}${end}`;
  });
}

/**
 * The constructs of a detection that the old engine evaluated differently. An
 * empty list means the rule answers as before.
 */
export function resultChanges(detection: Record<string, any>): string[] {
  const changes = new Set<string>();
  const names = selectionNames(detection);
  const conditions: unknown[] = ([] as unknown[]).concat(detection.condition ?? []);

  if (Array.isArray(detection.condition)) changes.add('list of conditions');
  if (names.some((n) => n !== n.toLowerCase())) changes.add('capitals in a selection name');
  if (names.some((n) => n.startsWith('_')) && conditions.some((c) => /\bthem\b/i.test(String(c)))) {
    changes.add('underscore selections in "them"');
  }

  for (const name of names) {
    const selection = detection[name];
    for (const item of ([] as unknown[]).concat(selection)) {
      if (typeof item !== 'object' || item === null) {
        // Keywords now read wildcards and escapes and look inside lists.
        changes.add('keywords');
        continue;
      }
      if (Array.isArray(selection)) changes.add('maps in a list');
      for (const [field, value] of Object.entries(item)) mapChanges(field, value, changes);
    }
  }
  return [...changes];
}

function mapChanges(name: string, value: unknown, changes: Set<string>): void {
  const key = parseFieldKey(name);
  const values: unknown[] = ([] as unknown[]).concat(value);

  if (key.field === '') changes.add('keywords');
  if (values.includes(null)) changes.add('null');
  if (key.cased || key.windash || key.exists) changes.add('|cased, |windash or |exists');
  if (key.encodings.some((e) => e !== 'base64')) changes.add('encoded values');
  if (key.comparator === 'cidr') changes.add('|cidr');
  if (key.comparator && ['gt', 'gte', 'lt', 'lte'].includes(key.comparator)) changes.add('numeric comparison');

  for (const v of values) {
    if (typeof v !== 'string') continue;
    if (key.comparator === 're') {
      const inline = splitInlineFlags(v);
      if (!key.reFlags.includes('i') || key.reFlags !== 'i' || inline.flags) changes.add('regular expression flags');
    } else if (/\\[*?\\]/.test(v)) {
      changes.add('escaped characters');
    } else if (key.comparator && /[*?]/.test(v)) {
      changes.add('wildcards inside contains, startswith or endswith');
    }
  }
}
