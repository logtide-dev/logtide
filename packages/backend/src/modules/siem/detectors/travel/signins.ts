/** Reads sign-ins out of stored (already masked) logs. No database, no network. */
import { matchesLogSearch, parseLogQuery, resolveMetadataPath, type LogSearchQuery } from '@logtide/shared';
import { containsMaskingLabel, isMaskingLabel } from '../../../pii-masking/masked-text.js';
import type { LogEntry } from '../../../sigma/detection-engine.js';
import { normalizeIp } from '../../../auth/origin-allowlist.js';
import { isIP } from 'node:net';
import type { SignInSource } from '../types.js';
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

/**
 * The one place that decides whether a log matches the search of a source.
 * Phase 4 of the search language plugs in here.
 */
export function compileMatcher(query: string): (log: SignInLog) => boolean {
  const parsed = parseLogQuery(query);
  if (!parsed.ok) return () => false;
  const compiled: LogSearchQuery = parsed.query;
  return (log) =>
    matchesLogSearch(
      {
        message: log.message ?? '',
        level: String(log.level ?? ''),
        service: String(log.service ?? ''),
        traceId: log.trace_id,
        metadata: log.metadata as Record<string, unknown> | undefined,
      },
      compiled,
    );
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

/**
 * The sign-in a log stands for, or why it cannot be judged; null when no
 * source matches. The place comes from the address when it can be read, else
 * from what the geoip step saved before masking.
 */
export function signInReader(sources: SignInSource[], lookup: PlaceLookup): (log: SignInLog, logIndex: number) => Extraction {
  const compiled = sources.map((source) => ({ source, matches: compileMatcher(source.query) }));
  return (log, logIndex) => {
    const hit = compiled.find((c) => c.matches(log));
    if (!hit) return null;
    const metadata = log.metadata as Record<string, unknown> | undefined;
    const user = readableUser(firstText(metadata, hit.source.userFields));
    if (!user) return 'no_user';
    const rawIp = firstText(metadata, hit.source.ipFields);
    const ip = readableIp(rawIp);
    const found = ip && isIP(ip) ? lookup(ip) : null;
    const place =
      (found && placeOf(found)) ?? placeOf(resolveMetadataPath(metadata, hit.source.geoField));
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
  };
}
