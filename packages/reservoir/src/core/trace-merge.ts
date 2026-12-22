import type { TraceRecord } from './types.js';

/**
 * Merges two partial summaries of the same trace with the upsertTraces
 * semantics: span counts add up, the window widens, error is sticky, and root
 * names from `next` win only when it carries them.
 */
export function mergeTraceSummary(prev: TraceRecord, next: TraceRecord): TraceRecord {
  const startTime = next.startTime.getTime() < prev.startTime.getTime() ? next.startTime : prev.startTime;
  const endTime = next.endTime.getTime() > prev.endTime.getTime() ? next.endTime : prev.endTime;
  return {
    ...prev,
    organizationId: prev.organizationId ?? next.organizationId,
    rootServiceName: next.rootServiceName ?? prev.rootServiceName,
    rootOperationName: next.rootOperationName ?? prev.rootOperationName,
    startTime,
    endTime,
    durationMs: endTime.getTime() - startTime.getTime(),
    spanCount: prev.spanCount + next.spanCount,
    error: prev.error || next.error,
    ...(prev.recount || next.recount ? { recount: true } : {}),
  };
}

/**
 * One summary for a trace stored under several projects (getTraceById over a
 * list): counts add up, the window covers every part, error is sticky. The
 * project, service and root names come from the part that starts first, or
 * from the first part that knows a root when that one does not.
 */
export function mergeTraceSummaries(parts: TraceRecord[]): TraceRecord | null {
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0];
  const ordered = [...parts].sort((a, b) => a.startTime.getTime() - b.startTime.getTime() || (a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0));
  const rooted = ordered.find((p) => p.rootServiceName !== undefined || p.rootOperationName !== undefined);
  let merged = ordered[0];
  for (const part of ordered.slice(1)) merged = mergeTraceSummary(merged, { ...part, rootServiceName: undefined, rootOperationName: undefined });
  return {
    ...merged,
    projectId: (rooted ?? ordered[0]).projectId,
    serviceName: (rooted ?? ordered[0]).serviceName,
    rootServiceName: rooted?.rootServiceName,
    rootOperationName: rooted?.rootOperationName,
  };
}

/** Collapses repeated (projectId, traceId) entries of one call into one summary each, first-seen order. */
export function collapseTraceSummaries(traces: TraceRecord[]): TraceRecord[] {
  const byKey = new Map<string, TraceRecord>();
  for (const trace of traces) {
    const key = `${trace.projectId}|${trace.traceId}`;
    const prev = byKey.get(key);
    byKey.set(key, prev ? mergeTraceSummary(prev, trace) : trace);
  }
  return [...byKey.values()];
}
