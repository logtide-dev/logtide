import { MITRE_TACTICS, type MitreTacticId } from '../constants/mitre-constants.js';
import { attackTechnique, attackTechniqueName, canonicalTechniqueId, normalizeTactic } from '../attack/index.js';

/** The entry of a tactic written any way: name with `-` or `_`, or TA0000. */
function tacticOf(tactic: string) {
  const key = normalizeTactic(tactic ?? '');
  return key ? MITRE_TACTICS[key.replace(/-/g, '_') as MitreTacticId] : undefined;
}

export function getTacticName(tacticId: string): string {
  return tacticOf(tacticId)?.name ?? formatTacticId(tacticId);
}

export function getTacticDescription(tacticId: string): string {
  return tacticOf(tacticId)?.description ?? '';
}

export function getTechniqueName(techniqueId: string): string {
  return attackTechniqueName(techniqueId) ?? techniqueId;
}

export function getTechniqueInfo(
  techniqueId: string
): { name: string; tactic: string; tacticName: string } | null {
  const technique = attackTechnique(techniqueId);
  if (!technique) return null;
  const tactic = technique.tactics[0].replace(/-/g, '_');
  return { name: technique.name, tactic, tacticName: getTacticName(tactic) };
}

function formatTacticId(tacticId: string): string {
  return tacticId
    .split('_')
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
}

export function getMitreUrl(techniqueId: string): string {
  const id = canonicalTechniqueId(techniqueId) ?? techniqueId;
  return `https://attack.mitre.org/techniques/${id.replace('.', '/')}/`;
}

export function getMitreTacticUrl(tacticId: string): string {
  return `https://attack.mitre.org/tactics/${tacticOf(tacticId)?.id ?? 'TA0000'}/`;
}

export function formatMitreTactic(tactic: string): string {
  const found = tacticOf(tactic);
  return found ? `${found.id}: ${found.name}` : tactic;
}

export function formatMitreTechnique(technique: string): string {
  if (technique.match(/^T\d{4}(\.\d{3})?$/i)) {
    return technique.toUpperCase();
  }
  return technique;
}
