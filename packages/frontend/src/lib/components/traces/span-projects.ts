import type { SpanRecord } from '$lib/api/traces';

/**
 * The spans that start a project's part of a trace sent to several projects
 * (a browser app and its API): those whose parent is in another project or not
 * loaded. Empty when every span is in one project, so single-project traces
 * show no project labels.
 */
export function projectBoundaries(spans: Pick<SpanRecord, 'span_id' | 'parent_span_id' | 'project_id'>[]): Set<string> {
  const projects = new Set(spans.map((s) => s.project_id).filter((p): p is string => !!p));
  if (projects.size <= 1) return new Set();
  const projectOf = new Map(spans.map((s) => [s.span_id, s.project_id]));
  const out = new Set<string>();
  for (const s of spans) {
    const parentProject = s.parent_span_id ? projectOf.get(s.parent_span_id) : undefined;
    if (parentProject === undefined || parentProject !== s.project_id) out.add(s.span_id);
  }
  return out;
}
