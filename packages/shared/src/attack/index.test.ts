import { describe, it, expect } from 'vitest';
import {
  ATTACK_PLATFORMS,
  ATTACK_TACTICS,
  ATTACK_TECHNIQUES,
  ATTACK_NOTICE,
  attackTechnique,
  canonicalTechniqueId,
  normalizeTactic,
  resolveAttack,
  techniqueAliases,
  techniqueIdsFromTags,
} from './index.js';

describe('ATT&CK data', () => {
  it('is v20.1: 15 tactics, 227 techniques, 479 sub-techniques', () => {
    expect(ATTACK_TACTICS).toHaveLength(15);
    const all = [...ATTACK_TECHNIQUES.values()];
    expect(all.filter((t) => !t.parentId)).toHaveLength(227);
    expect(all.filter((t) => t.parentId)).toHaveLength(479);
    expect(ATTACK_NOTICE).toContain('The MITRE Corporation');
  });

  it('gives every technique a tactic of the matrix, a platform and, if nested, a parent', () => {
    const tactics = new Set(ATTACK_TACTICS.map((t) => t.key));
    for (const t of ATTACK_TECHNIQUES.values()) {
      expect(t.tactics.length).toBeGreaterThan(0);
      expect(t.tactics.every((key) => tactics.has(key))).toBe(true);
      expect(t.platforms.every((p) => ATTACK_PLATFORMS.includes(p))).toBe(true);
      if (t.parentId) expect(ATTACK_TECHNIQUES.has(t.parentId)).toBe(true);
    }
  });

  it('has no Defense Evasion', () => {
    expect(ATTACK_TACTICS.map((t) => t.key)).toEqual(
      expect.arrayContaining(['stealth', 'defense-impairment'])
    );
    expect(ATTACK_TACTICS.map((t) => t.key)).not.toContain('defense-evasion');
  });
});

describe('reading stored identifiers', () => {
  it('translates a revoked technique', () => {
    expect(canonicalTechniqueId('t1562.001')).toBe('T1685');
    expect(canonicalTechniqueId('T1086')).toBe('T1059.001');
    expect(attackTechnique('T1562')?.id).toBe('T1685');
  });

  it('lists every identifier that means the same technique', () => {
    expect(techniqueAliases('T1685')).toEqual(expect.arrayContaining(['T1685', 'T1562', 'T1562.001']));
    expect(techniqueAliases('T1059.001')).toEqual(expect.arrayContaining(['T1086']));
  });

  it('keeps an unknown identifier and rejects a badly written one', () => {
    expect(canonicalTechniqueId('T9999')).toBe('T9999');
    expect(attackTechnique('T9999')).toBeNull();
    for (const bad of ['T105', 'T10590', 'T1059.1', 'T1059.0010', '1059', 'TA0002', '']) {
      expect(canonicalTechniqueId(bad)).toBeNull();
    }
  });

  it('reads sigma tags strictly', () => {
    expect(
      techniqueIdsFromTags(['attack.t1059.001', 'ATTACK.T1562', 'attack.t10590', 'attack.t1059.1', 'cve.t1001', 'attack.execution'])
    ).toEqual(['T1059.001', 'T1685']);
  });

  it('normalizes tactic names, old ones too', () => {
    expect(normalizeTactic('privilege_escalation')).toBe('privilege-escalation');
    expect(normalizeTactic('defense-evasion')).toBe('stealth');
    expect(normalizeTactic('defense_evasion')).toBe('stealth');
    expect(normalizeTactic('TA0002')).toBe('execution');
    expect(normalizeTactic('nonsense')).toBeNull();
  });

  it('takes tactics from the techniques, not from what was stored', () => {
    expect(resolveAttack(['T1562.001'], ['defense-evasion'])).toEqual({
      techniques: ['T1685'],
      tactics: ['defense-impairment'],
    });
  });

  it('keeps a stored tactic that no technique explains', () => {
    expect(resolveAttack([], ['execution', 'defense-evasion'])).toEqual({
      techniques: [],
      tactics: ['execution', 'stealth'],
    });
    expect(resolveAttack(['T9999'], ['impact'])).toEqual({ techniques: ['T9999'], tactics: ['impact'] });
    expect(resolveAttack(null, null)).toEqual({ techniques: [], tactics: [] });
  });

  it('leaves a stored value that is not an identifier as it was', () => {
    expect(resolveAttack(['T9999.9'], null).techniques).toEqual(['T9999.9']);
  });

  it('drops the old Defense Evasion when a technique already says the tactic', () => {
    expect(resolveAttack(['T1059'], ['execution', 'defense-evasion']).tactics).toEqual(['execution']);
  });
});
