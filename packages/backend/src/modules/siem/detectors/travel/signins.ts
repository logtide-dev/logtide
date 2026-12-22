/** Reads sign-ins out of stored (already masked) logs. No database, no network. */
import { matchesLogSearch, parseLogQuery, resolveMetadataPath, type LogSearchQuery } from '@logtide/shared';
import { containsMaskingLabel, isMaskingLabel } from '../../../pii-masking/masked-text.js';
import type { LogEntry } from '../../../sigma/detection-engine.js';
import { normalizeIp } from '../../../auth/origin-allowlist.js';
import { isIP } from 'node:net';
import type { SignInSource } from './config.js';
import { userKey } from './places.js';
import type { GeoPlace } from './types.js';

export type SignInLog = LogEntry & { id: string };

export interface ExtractedSignIn {
  logIndex: number;
  logId: string;
  user: string;
  userKey: string;
  ip: string | null;
  place: GeoPlace;
  at: Date;
}

export type PlaceLookup = (ip: string) => {
  city: string | null;
  countryCode: string;
  latitude: number;
  longitude: number;
  accuracy: number | null;
} | null;

const MAX_USER = 256;

/** Logs matched in one go before other work gets the event loop back. */
const MATCH_SLICE = 250;

/**
 * The one place that decides which logs a search takes: for each log, the
 * position of the first query that matches it, -1 for none. A query many
 * detectors share is evaluated once.
 *
 * Asynchronous and by batch on purpose: a search with a regular expression
 * (phase 4 of the search language) has to run it on the threads of the grok
 * pool, never here. Until then such a query is refused when saved.
 */
export function createLogMatcher(queries: string[]): (logs: SignInLog[]) => Promise<number[]> {
  const distinct = [...new Set(queries)];
  const compiled = distinct.map((query): LogSearchQuery | null => {
    const parsed = parseLogQuery(query);
    return parsed.ok ? parsed.query : null;
  });
  const firstPosition = distinct.map((query) => queries.indexOf(query));
  return async (logs) => {
    const out: number[] = [];
    for (let i = 0; i < logs.length; i++) {
      if (i > 0 && i % MATCH_SLICE === 0) await new Promise((resolve) => setImmediate(resolve));
      const log = logs[i];
      const matchable = {
        message: log.message ?? '',
        level: String(log.level ?? ''),
        service: String(log.service ?? ''),
        traceId: log.trace_id,
        metadata: log.metadata as Record<string, unknown> | undefined,
      };
      const hit = compiled.findIndex((query) => query !== null && matchesLogSearch(matchable, query));
      out.push(hit < 0 ? -1 : firstPosition[hit]);
    }
    return out;
  };
}

function firstText(metadata: Record<string, unknown> | undefined, paths: string[]): string | null {
  for (const path of paths) {
    const value = resolveMetadataPath(metadata, path);
    if (typeof value === 'string' && value.trim() && value.trim() !== '-') return value.trim();
  }
  return null;
}

/** `isMaskingLabel` without its type guard, which would leave `never` behind. */
const isLabel = (value: string): boolean => isMaskingLabel(value);

/** A name that identifies somebody: a hash does, a redaction does not. */
function readableUser(raw: string | null): string | null {
  if (!raw || raw.length > MAX_USER) return null;
  if (isLabel(raw)) return raw.startsWith('[HASH:') ? raw : null;
  return containsMaskingLabel(raw) || raw.includes('***') ? null : raw;
}

/** An address, the hash written in its place, or null. */
function readableIp(raw: string | null): string | null {
  if (!raw) return null;
  if (isLabel(raw)) return raw.startsWith('[HASH:') ? raw : null;
  const ip = normalizeIp(raw);
  return isIP(ip) ? ip : null;
}

function placeOf(value: unknown): GeoPlace | null {
  if (!value || typeof value !== 'object') return null;
  const g = value as Record<string, unknown>;
  if (typeof g.latitude !== 'number' || typeof g.longitude !== 'number') return null;
  if (typeof g.city !== 'string' || !g.city || typeof g.countryCode !== 'string') return null;
  if (containsMaskingLabel(g.city)) return null;
  return {
    lat: g.latitude,
    lon: g.longitude,
    city: g.city.slice(0, 100),
    countryCode: g.countryCode.slice(0, 2),
    accuracyKm: typeof g.accuracy === 'number' ? Math.round(g.accuracy) : null,
  };
}

export type Extraction = ExtractedSignIn | 'no_user' | 'no_place' | null;

function signInOf(log: SignInLog, logIndex: number, source: SignInSource, lookup: PlaceLookup): Extraction {
  const metadata = log.metadata as Record<string, unknown> | undefined;
  const user = readableUser(firstText(metadata, source.userFields));
  if (!user) return 'no_user';
  const ip = readableIp(firstText(metadata, source.ipFields));
  const found = ip && isIP(ip) ? lookup(ip) : null;
  const place = (found && placeOf(found)) ?? placeOf(resolveMetadataPath(metadata, source.geoField));
  if (!place) return 'no_place';
  const at = new Date(log.time as unknown as string);
  return {
    logIndex,
    logId: log.id,
    user,
    userKey: userKey(user),
    ip,
    place,
    at: Number.isNaN(at.getTime()) ? new Date() : at,
  };
}

/**
 * For each log, the sign-in it stands for, or why it cannot be judged; null
 * when no source matches. The place comes from the address when it can be
 * read, else from what the geoip step saved before masking.
 */
export function signInReader(sources: SignInSource[], lookup: PlaceLookup): (logs: SignInLog[]) => Promise<Extraction[]> {
  const match = createLogMatcher(sources.map((s) => s.query));
  return async (logs) =>
    (await match(logs)).map((hit, i) => (hit < 0 ? null : signInOf(logs[i], i, sources[hit], lookup)));
}
