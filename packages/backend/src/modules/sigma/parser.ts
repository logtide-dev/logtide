import yaml from 'js-yaml';
import { randomUUID } from 'crypto';
import type { SigmaRule, ParsedSigmaRule } from './types.js';

/**
 * Parse and validate Sigma YAML
 */
/** Sigma ids starting with this prefix belong to detection packs and cannot be imported. */
export const RESERVED_PACK_SIGMA_ID_PREFIX = 'pack-';

export function isReservedPackSigmaId(id: string | null | undefined): boolean {
  return typeof id === 'string' && id.toLowerCase().startsWith(RESERVED_PACK_SIGMA_ID_PREFIX);
}

/** Nodes a rule may have once its YAML aliases are written out, and how deep. */
const MAX_RULE_NODES = 50_000;
const MAX_RULE_DEPTH = 32;
/** Characters of text a rule may hold once written out; a rule file is at most 64 KiB. */
const MAX_RULE_TEXT = 256 * 1024;

/** Aliases let a few lines stand for millions of values: count them all. */
function expandsTooFar(value: unknown): boolean {
  let nodes = 0;
  let text = 0;
  const walk = (node: unknown, depth: number): boolean => {
    if (++nodes > MAX_RULE_NODES || depth > MAX_RULE_DEPTH) return true;
    if (typeof node === 'string') return (text += node.length) > MAX_RULE_TEXT;
    if (node === null || typeof node !== 'object' || node instanceof Date) return false;
    for (const child of Object.values(node)) if (walk(child, depth + 1)) return true;
    return false;
  };
  return walk(value, 0);
}

export class SigmaParser {
  /**
   * Parse YAML string into Sigma rule
   */
  static parseYaml(yamlContent: string): SigmaRule {
    try {
      const parsed = yaml.load(yamlContent) as SigmaRule;

      if (!parsed || typeof parsed !== 'object') {
        throw new Error('Invalid YAML: expected object');
      }
      if (expandsTooFar(parsed)) {
        throw new Error('The rule is too large once its YAML aliases are written out');
      }

      return parsed;
    } catch (error) {
      if (error instanceof Error) {
        throw new Error(`YAML parsing failed: ${error.message}`);
      }
      throw new Error('YAML parsing failed: unknown error');
    }
  }

  /**
   * Validate required fields
   */
  static validate(rule: SigmaRule): { valid: boolean; errors: string[] } {
    const errors: string[] = [];

    if ('correlation' in rule) {
      return { valid: false, errors: ['Sigma correlation rules are not supported yet'] };
    }
    if ('filter' in rule) {
      return { valid: false, errors: ['Sigma filter rules are not supported yet'] };
    }

    // Required: title
    if (!rule.title || typeof rule.title !== 'string') {
      errors.push('Missing or invalid "title" field');
    }

    // Required: logsource
    if (!rule.logsource || typeof rule.logsource !== 'object') {
      errors.push('Missing or invalid "logsource" field');
    }

    // Required: detection
    if (!rule.detection || typeof rule.detection !== 'object') {
      errors.push('Missing or invalid "detection" field');
    } else {
      // Detection must have a condition
      if (!rule.detection.condition) {
        errors.push('Missing "detection.condition" field');
      }
    }

    // Validate level (if present)
    if (rule.level) {
      const validLevels = ['informational', 'low', 'medium', 'high', 'critical'];
      if (!validLevels.includes(rule.level)) {
        errors.push(
          `Invalid "level": ${rule.level}. Must be one of: ${validLevels.join(', ')}`
        );
      }
    }

    // Validate status (if present)
    if (rule.status) {
      const validStatuses = ['experimental', 'test', 'stable', 'deprecated', 'unsupported'];
      if (!validStatuses.includes(rule.status)) {
        errors.push(
          `Invalid "status": ${rule.status}. Must be one of: ${validStatuses.join(', ')}`
        );
      }
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  /**
   * Normalize and enrich parsed rule
   */
  static normalize(rule: SigmaRule): ParsedSigmaRule {
    return {
      ...rule,
      id: rule.id || randomUUID(),
      level: rule.level || 'medium',
      status: rule.status || 'stable',
    };
  }

  /**
   * Parse, validate, and normalize Sigma YAML
   */
  static parse(yamlContent: string): {
    rule: ParsedSigmaRule | null;
    errors: string[];
  } {
    try {
      // Step 1: Parse YAML
      const raw = this.parseYaml(yamlContent);

      // Step 2: Validate
      const validation = this.validate(raw);
      if (!validation.valid) {
        return {
          rule: null,
          errors: validation.errors,
        };
      }

      // Step 3: Normalize
      const normalized = this.normalize(raw);

      return {
        rule: normalized,
        errors: [],
      };
    } catch (error) {
      if (error instanceof Error) {
        return {
          rule: null,
          errors: [error.message],
        };
      }
      return {
        rule: null,
        errors: ['Unknown parsing error'],
      };
    }
  }
}
