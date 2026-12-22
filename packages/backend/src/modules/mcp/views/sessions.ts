import type { SessionEvent, SessionSummary } from '../../sessions/service.js';
import type { WebVitalsSummary } from '../../web-vitals/service.js';
import { truncateLog } from '../output.js';

const iso = (v: Date | string | null | undefined): string | null => (v == null ? null : new Date(v).toISOString());

/** Session fields an agent needs. `user` is the debugging key and is returned as stored. */
export function viewSession(s: SessionSummary) {
  return {
    sessionId: s.sessionId,
    service: s.service,
    firstEvent: iso(s.firstEvent),
    lastEvent: iso(s.lastEvent),
    durationMs: s.durationMs,
    eventCount: s.eventCount,
    errorCount: s.errorCount,
    browser: s.browser ?? null,
    os: s.os ?? null,
    device: s.device ?? null,
    entryUrl: s.entryUrl ?? null,
    user: s.user ?? null,
  };
}

/** One session event, message and metadata shortened like a log list entry. */
export function viewSessionEvent(e: SessionEvent) {
  const t = truncateLog(e);
  return {
    id: t.id,
    time: t.time,
    service: t.service,
    level: t.level,
    message: t.message,
    metadata: t.metadata ?? null,
    traceId: t.traceId ?? null,
    spanId: t.spanId ?? null,
    errorGroupId: t.errorGroupId ?? null,
  };
}

const MCP_ROUTES = 20;

export function viewWebVitals(s: WebVitalsSummary) {
  return {
    from: s.from,
    to: s.to,
    sampleCount: s.sampleCount,
    skipped: s.skipped,
    truncated: s.truncated,
    metrics: s.metrics.map((m) => ({
      name: m.name,
      p75: m.p75,
      rating: m.rating,
      samples: m.samples,
      distribution: m.distribution,
    })),
    // The service returns every route the page sorts; an answer for a model holds the busiest.
    routes: s.routes.slice(0, MCP_ROUTES).map((r) => ({ route: r.route, samples: r.samples, metrics: r.metrics })),
  };
}
