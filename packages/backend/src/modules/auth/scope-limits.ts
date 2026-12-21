/**
 * Most project ids one request may list in `projectId`. Shared by the trace
 * style scope (resolveScopeProjects) and the organization lists
 * (resolveOrgProjectFilter). The pages send every project id when nothing is
 * selected, so this is above any organization we expect.
 */
export const MAX_SCOPE_PROJECTS = 500;
