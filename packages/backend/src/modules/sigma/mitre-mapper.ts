/**
 * MITRE ATT&CK Mapper
 *
 * Maps Sigma tags to the techniques and tactics of the ATT&CK version LogTide
 * ships (see @logtide/shared attack data). Techniques are stored as the tag
 * writes them and translated when read.
 */

import { ATTACK_TACTICS, ATTACK_TECHNIQUES, attackTechnique, normalizeTactic } from '@logtide/shared';

export interface MITRETechnique {
  id: string; // e.g., "T1059"
  name: string; // e.g., "Command and Scripting Interpreter"
  tactic: string; // e.g., "execution"
  subtechnique?: string; // set on sub-techniques, e.g. "T1059.001"
}

export interface MITRETactic {
  id: string; // e.g., "TA0002"
  name: string; // e.g., "execution"
}

const TECHNIQUE_TAG = /^attack\.(t\d{4}(?:\.\d{3})?)$/i;
const TACTIC_TAG = /^attack\.([a-z_-]+)$/i;

function toTechnique(id: string, name: string, tactic: string): MITRETechnique {
  return { id, name, tactic, ...(id.includes('.') ? { subtechnique: id } : {}) };
}

export class MITREMapper {
  /**
   * Extract MITRE techniques from Sigma tags: attack.t1059, attack.t1059.001
   */
  static extractTechniques(tags: string[]): string[] {
    const ids = (tags ?? []).map((tag) => TECHNIQUE_TAG.exec(tag)?.[1].toUpperCase());
    return [...new Set(ids.filter((id): id is string => !!id))];
  }

  /**
   * Extract MITRE tactics from Sigma tags and from the techniques they name
   */
  static extractTactics(tags: string[]): string[] {
    const named = (tags ?? []).map((tag) => normalizeTactic(TACTIC_TAG.exec(tag)?.[1] ?? ''));
    const implied = this.extractTechniques(tags).flatMap((id) => attackTechnique(id)?.tactics ?? []);
    return [...new Set([...named, ...implied].filter((key): key is string => !!key))];
  }

  /**
   * Get technique details
   */
  static getTechniqueInfo(techniqueId: string): MITRETechnique | null {
    const technique = attackTechnique(techniqueId);
    return technique ? toTechnique(technique.id, technique.name, technique.tactics[0]) : null;
  }

  /**
   * Get tactic details
   */
  static getTacticInfo(tacticName: string): MITRETactic | null {
    const key = normalizeTactic(tacticName);
    const tactic = ATTACK_TACTICS.find((t) => t.key === key);
    return tactic ? { id: tactic.id, name: tactic.key } : null;
  }

  /**
   * Get all tactics
   */
  static getAllTactics(): MITRETactic[] {
    return ATTACK_TACTICS.map((t) => ({ id: t.id, name: t.key }));
  }

  /**
   * Get techniques by tactic
   */
  static getTechniquesByTactic(tacticName: string): MITRETechnique[] {
    const key = normalizeTactic(tacticName);
    return [...ATTACK_TECHNIQUES.values()]
      .filter((t) => !!key && t.tactics.includes(key))
      .map((t) => toTechnique(t.id, t.name, key!));
  }

  /**
   * Parse all MITRE info from Sigma tags
   */
  static parseFromTags(tags: string[]): {
    techniques: string[];
    tactics: string[];
  } {
    return {
      techniques: this.extractTechniques(tags),
      tactics: this.extractTactics(tags),
    };
  }
}
