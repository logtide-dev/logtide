import type { SigmaRuleDetail } from '@logtide/shared';

/** For the middle of a sentence. */
export const ALL_PROJECTS = 'all projects';

/** The projects a rule is kept to, null when it runs in all of them. */
export const ruleProjectIds = (rule: Pick<SigmaRuleDetail, 'override' | 'projectId'>): string[] | null =>
  rule.override?.projectIds ?? (rule.projectId ? [rule.projectId] : null);

/** The same in words. `projects` is null while the names are asked for. */
export function ruleProjects(ids: string[] | null, projects: Array<{ id: string; name: string }> | null): string {
  if (!ids) return ALL_PROJECTS;
  if (!projects) return ids.length === 1 ? 'one project' : `${ids.length.toLocaleString('en-US')} projects`;
  return ids.map((id) => projects.find((p) => p.id === id)?.name ?? 'Unknown project').join(', ');
}
