import type { SpanRecord } from '$lib/api/traces';
import { systemIcon, type SystemIcon } from './system-icons';

export type BadgeTone = 'info' | 'success' | 'warning' | 'critical' | 'destructive' | 'muted';
export interface SpanBadgeInfo {
  label: string;
  tone: BadgeTone;
  title: string;
  /** Brand mark of a known database, messaging or Gen AI system. */
  icon?: SystemIcon;
}

const ATTR_TEXT_MAX = 200;

/** Safe stringify for search, columns and badges: never throws, long strings are cut. */
export function attrText(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text: string;
  if (typeof value === 'string') {
    text = value;
  } else if (typeof value === 'object') {
    try {
      text = JSON.stringify(value) ?? '';
    } catch {
      text = '[unserializable]';
    }
  } else {
    text = String(value);
  }
  return text.length > ATTR_TEXT_MAX ? text.slice(0, ATTR_TEXT_MAX) + '...' : text;
}

function pick(attrs: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    const v = attrs[key];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

export function methodTone(method: string): BadgeTone {
  switch (method.toUpperCase()) {
    case 'GET':
      return 'info';
    case 'POST':
    case 'PUT':
    case 'PATCH':
      return 'warning';
    case 'DELETE':
      return 'destructive';
    default:
      return 'muted';
  }
}

function statusTone(code: number): BadgeTone {
  if (code >= 500) return 'destructive';
  if (code >= 400) return 'warning';
  if (code >= 300) return 'info';
  if (code >= 200) return 'success';
  return 'muted';
}

/** Adds the brand icon when the system value is a known one. */
function withIcon(badge: SpanBadgeInfo, system: unknown): SpanBadgeInfo {
  const icon = system === undefined ? null : systemIcon(attrText(system));
  return icon ? { ...badge, icon } : badge;
}

/** At most two badges, in priority order: method, status, db, messaging, cache, gen_ai. */
export function spanBadges(span: SpanRecord): SpanBadgeInfo[] {
  const attrs = span.attributes;
  if (!attrs) return [];
  const out: SpanBadgeInfo[] = [];

  const method = pick(attrs, 'http.request.method', 'http.method');
  if (method !== undefined) {
    const label = attrText(method).toUpperCase();
    out.push({ label, tone: methodTone(label), title: `HTTP method ${label}` });
  }

  const status = pick(attrs, 'http.response.status_code', 'http.status_code');
  if (status !== undefined) {
    const code = Number(status);
    out.push({
      label: attrText(status),
      tone: Number.isFinite(code) ? statusTone(code) : 'muted',
      title: `HTTP status ${attrText(status)}`,
    });
  }

  const db = pick(attrs, 'db.system.name', 'db.system');
  if (db !== undefined) out.push(withIcon({ label: attrText(db), tone: 'muted', title: `Database ${attrText(db)}` }, db));

  const messaging = pick(attrs, 'messaging.system');
  if (messaging !== undefined) {
    out.push(
      withIcon({ label: attrText(messaging), tone: 'muted', title: `Messaging ${attrText(messaging)}` }, messaging)
    );
  }

  const cache = attrs['cache.hit'];
  if (typeof cache === 'boolean') {
    out.push(
      cache
        ? { label: 'hit', tone: 'success', title: 'Cache hit' }
        : { label: 'miss', tone: 'muted', title: 'Cache miss' }
    );
  }

  const genAi = pick(attrs, 'gen_ai.operation.name');
  if (genAi !== undefined) {
    const provider = pick(attrs, 'gen_ai.provider.name', 'gen_ai.system');
    out.push(
      withIcon({ label: attrText(genAi), tone: 'critical', title: `GenAI operation ${attrText(genAi)}` }, provider)
    );
  }

  return out.slice(0, 2);
}

export interface GenAiSummary {
  rows: Array<{ label: string; value: string }>;
}

export function genAiSummary(attrs: Record<string, unknown> | null): GenAiSummary | null {
  if (!attrs || !Object.keys(attrs).some((k) => k.startsWith('gen_ai.'))) return null;
  const rows: Array<{ label: string; value: string }> = [];
  const add = (label: string, ...keys: string[]) => {
    const v = pick(attrs, ...keys);
    if (v === undefined) return;
    const value =
      typeof v === 'number' ? v.toLocaleString('en-US') : Array.isArray(v) ? v.map((x) => attrText(x)).join(', ') : attrText(v);
    rows.push({ label, value });
  };
  add('Provider', 'gen_ai.provider.name', 'gen_ai.system');
  add('Operation', 'gen_ai.operation.name');
  add('Request model', 'gen_ai.request.model');
  add('Response model', 'gen_ai.response.model');
  add('Input tokens', 'gen_ai.usage.input_tokens');
  add('Output tokens', 'gen_ai.usage.output_tokens');
  add('Finish reason', 'gen_ai.response.finish_reasons');
  return { rows };
}

export function operationBucket(
  durationMs: number,
  p: { p50: number; p95: number; p99: number }
): 'typical' | 'above median' | 'slow' | 'very slow' {
  if (durationMs < p.p50) return 'typical';
  if (durationMs < p.p95) return 'above median';
  if (durationMs < p.p99) return 'slow';
  return 'very slow';
}
