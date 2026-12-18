import type { SpanRecord } from '$lib/api/traces';

export const T0 = Date.parse('2026-10-22T10:00:00.000Z');

export function sp(
  id: string,
  parent: string | null,
  start: number,
  end: number,
  extra: Partial<SpanRecord> = {}
): SpanRecord {
  return {
    span_id: id,
    trace_id: 't',
    parent_span_id: parent,
    service_name: 'api',
    operation_name: 'op',
    start_time: new Date(T0 + start).toISOString(),
    end_time: new Date(T0 + end).toISOString(),
    duration_ms: end - start,
    kind: 'INTERNAL',
    status_code: 'OK',
    status_message: null,
    attributes: null,
    events: null,
    links: null,
    resource_attributes: null,
    scope_name: null,
    scope_version: null,
    ...extra,
  };
}

export const op = (name: string, service = 'api'): Partial<SpanRecord> => ({ operation_name: name, service_name: service });

/** A small trace: root, auth, db with a query below it. `p` prefixes the span ids. */
export function smallTrace(p: string, dbEnd = 90): SpanRecord[] {
  return [
    sp(`${p}r`, null, 0, 100, op('root', 'web')),
    sp(`${p}a`, `${p}r`, 0, 40, op('auth', 'auth')),
    sp(`${p}b`, `${p}r`, 40, dbEnd, op('db', 'pg')),
    sp(`${p}c`, `${p}b`, 50, 70, op('query', 'pg')),
  ];
}

export function traceRecord(id: string, spans: SpanRecord[]) {
  const starts = spans.map((s) => Date.parse(s.start_time));
  const ends = spans.map((s) => Date.parse(s.end_time));
  return {
    trace_id: id,
    service_name: 'web',
    root_service_name: 'web',
    root_operation_name: 'root',
    start_time: new Date(Math.min(...starts)).toISOString(),
    end_time: new Date(Math.max(...ends)).toISOString(),
    duration_ms: Math.max(...ends) - Math.min(...starts),
    span_count: spans.length,
    error: spans.some((s) => s.status_code === 'ERROR'),
  };
}
