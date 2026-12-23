import crypto from 'crypto';
import { getConnection, isRedisAvailable } from '../queue/connection.js';
import { config } from '../config/index.js';
import { ask, tell } from './redis-ask.js';

/**
 * Cache TTL constants (in seconds)
 */
export const CACHE_TTL = {
  SESSION: 30 * 60, // 30 minutes
  API_KEY: 60, // 1 minute
  METADATA: 5 * 60, // 5 minutes
  QUERY: 60, // 1 minute
  STATS: 5 * 60, // 5 minutes
  TRACE: 5 * 60, // 5 minutes
  SIGMA_RULES: 60 * 60, // 1 hour
  ADMIN: 60, // 1 minute
  SETTINGS: 5 * 60, // 5 minutes - system settings
} as const;

/**
 * Cache key prefixes for namespacing
 */
export const CACHE_PREFIX = {
  SESSION: 'session',
  API_KEY: 'api-key',
  ORG: 'org',
  PROJECT: 'project',
  QUERY: 'query',
  TRACE: 'trace',
  STATS: 'stats',
  SIGMA: 'sigma',
  ADMIN: 'admin',
  SETTINGS: 'settings',
} as const;

/**
 * Cache statistics for monitoring
 */
export interface CacheStats {
  hits: number;
  misses: number;
  hitRate: number;
  keyCount: number;
  memoryUsage: string;
}

/**
 * In-memory hit/miss counters (reset on restart)
 */
let cacheHits = 0;
let cacheMisses = 0;

/**
 * Check if caching is enabled
 *
 * Caching requires both:
 * 1. CACHE_ENABLED=true in config
 * 2. Redis to be available (REDIS_URL set)
 */
export function isCacheEnabled(): boolean {
  return config.CACHE_ENABLED && isRedisAvailable() && getConnection() !== null;
}

/**
 * Get custom TTL from config or use default
 */
export function getCacheTTL(defaultTTL: number): number {
  // A global CACHE_TTL override only tunes the generic query cache. It must NOT
  // clamp semantic TTLs (sessions, OIDC state, settings, provider config, etc.),
  // which would otherwise shorten session lifetimes or stretch security-sensitive
  // caches whenever an operator tunes the query cache.
  if (config.CACHE_TTL && config.CACHE_TTL !== 60 && defaultTTL === CACHE_TTL.QUERY) {
    return config.CACHE_TTL;
  }
  return defaultTTL;
}

/**
 * Generate a deterministic hash for cache key params
 */
export function hashParams(params: Record<string, unknown>): string {
  // Sort keys for deterministic output
  const sorted = Object.keys(params)
    .sort()
    .reduce((acc, key) => {
      acc[key] = params[key];
      return acc;
    }, {} as Record<string, unknown>);

  return crypto
    .createHash('sha256')
    .update(JSON.stringify(sorted))
    .digest('hex')
    .substring(0, 16);
}

/** Logs a failed command; whoever waits for it gets the fallback. */
const failed = (what: string, key: string) => (error: unknown) => {
  console.error(`[Cache] Error ${what}:`, key, error);
  throw error;
};

/** Patterns to delete as soon as Redis is back, once each however often they are asked for. */
const pendingPatterns = new Set<string>();

/**
 * CacheManager - Type-safe Redis caching utility
 */
export const CacheManager = {
  /**
   * Build cache key for sessions
   */
  sessionKey(token: string): string {
    return `${CACHE_PREFIX.SESSION}:${token}`;
  },

  /**
   * Build cache key for API keys
   */
  apiKeyKey(keyHash: string): string {
    return `${CACHE_PREFIX.API_KEY}:${keyHash}`;
  },

  /**
   * Build cache key for organization metadata
   */
  orgKey(orgId: string): string {
    return `${CACHE_PREFIX.ORG}:${orgId}`;
  },

  /**
   * Build cache key for user's organizations list
   */
  userOrgsKey(userId: string): string {
    return `${CACHE_PREFIX.ORG}:user:${userId}`;
  },

  /**
   * Build cache key for project metadata
   */
  projectKey(projectId: string): string {
    return `${CACHE_PREFIX.PROJECT}:${projectId}`;
  },

  /**
   * Build cache key for org's projects list
   */
  orgProjectsKey(orgId: string): string {
    return `${CACHE_PREFIX.PROJECT}:org:${orgId}`;
  },

  /**
   * Build cache key for query results
   */
  queryKey(projectId: string | string[], params: Record<string, unknown>): string {
    const projectPart = Array.isArray(projectId) ? projectId.sort().join(',') : projectId;
    return `${CACHE_PREFIX.QUERY}:${projectPart}:${hashParams(params)}`;
  },

  /**
   * Build cache key for trace queries
   */
  traceKey(projectId: string, traceId: string): string {
    return `${CACHE_PREFIX.TRACE}:${projectId}:${traceId}`;
  },

  /**
   * Build cache key for statistics
   */
  statsKey(projectId: string, type: string, params?: Record<string, unknown>): string {
    const base = `${CACHE_PREFIX.STATS}:${projectId}:${type}`;
    return params ? `${base}:${hashParams(params)}` : base;
  },

  /**
   * Build cache key for Sigma rules
   */
  sigmaRulesKey(orgId: string): string {
    return `${CACHE_PREFIX.SIGMA}:rules:${orgId}`;
  },

  /**
   * Build cache key for admin stats
   */
  adminStatsKey(type: string): string {
    return `${CACHE_PREFIX.ADMIN}:${type}`;
  },

  /**
   * Build cache key for system settings
   */
  settingsKey(key: string): string {
    return `${CACHE_PREFIX.SETTINGS}:${key}`;
  },

  /**
   * Get a cached value
   */
  async get<T>(key: string): Promise<T | null> {
    const conn = getConnection();
    if (!isCacheEnabled() || !conn) {
      return null;
    }

    try {
      const cached = await ask(conn, () => conn.get(key).catch(failed('getting key', key)), null);
      if (cached) {
        cacheHits++;
        return JSON.parse(cached) as T;
      }
      cacheMisses++;
      return null;
    } catch (error) {
      console.error('[Cache] Error getting key:', key, error);
      cacheMisses++;
      return null;
    }
  },

  /**
   * Set a cached value with TTL
   */
  async set<T>(key: string, value: T, ttl: number = CACHE_TTL.QUERY): Promise<void> {
    const conn = getConnection();
    if (!isCacheEnabled() || !conn) {
      return;
    }

    try {
      const text = JSON.stringify(value);
      await ask(conn, () => conn.setex(key, getCacheTTL(ttl), text).catch(failed('setting key', key)), null);
    } catch (error) {
      console.error('[Cache] Error setting key:', key, error);
    }
  },

  /**
   * Delete a specific key. While Redis is away the delete is kept and sent when
   * it is back, before any later read of this process: a revoked session or key
   * is not found in the cache again.
   */
  async delete(key: string): Promise<void> {
    const conn = getConnection();
    if (!conn) {
      return;
    }

    await tell(conn, () => conn.del(key).catch(failed('deleting key', key)), 0);
  },

  /**
   * Delete keys matching a pattern using SCAN (non-blocking)
   * IMPORTANT: Uses SCAN instead of KEYS to avoid blocking Redis
   * While Redis is away it is done when it is back, without being waited for.
   */
  async deletePattern(pattern: string): Promise<number> {
    const conn = getConnection();
    if (!conn) {
      return 0;
    }

    const scanAndDelete = async (): Promise<number> => {
      let cursor = '0';
      let totalDeleted = 0;

      do {
        // SCAN is O(1) per call, iterates incrementally
        const [nextCursor, keys] = await conn.scan(
          cursor,
          'MATCH', pattern,
          'COUNT', 100  // Process 100 keys per iteration
        );
        cursor = nextCursor;

        if (keys.length > 0) {
          // Use UNLINK for async deletion (non-blocking)
          await conn.unlink(...keys);
          totalDeleted += keys.length;
        }
      } while (cursor !== '0');

      return totalDeleted;
    };

    if (conn.status === 'ready' || conn.status === undefined) {
      return scanAndDelete().catch(failed('deleting pattern', pattern)).catch(() => 0);
    }
    if (pendingPatterns.has(pattern)) return 0;
    pendingPatterns.add(pattern);
    return tell(
      conn,
      () =>
        scanAndDelete()
          .catch(failed('deleting pattern', pattern))
          .finally(() => pendingPatterns.delete(pattern)),
      0
    );
  },

  /**
   * Invalidate all query caches for a project
   * Called when new logs are ingested
   */
  async invalidateProjectQueries(projectId: string): Promise<void> {
    await this.deletePattern(`${CACHE_PREFIX.QUERY}:*${projectId}*`);
    await this.deletePattern(`${CACHE_PREFIX.STATS}:${projectId}:*`);
    // A trace lookup over several projects keys on their comma-joined ids.
    await this.deletePattern(`${CACHE_PREFIX.TRACE}:*${projectId}*`);
  },

  /**
   * Invalidate organization-related caches
   */
  async invalidateOrgCache(orgId: string): Promise<void> {
    await this.delete(this.orgKey(orgId));
    await this.delete(this.orgProjectsKey(orgId));
  },

  /**
   * Invalidate project-related caches
   */
  async invalidateProjectCache(projectId: string): Promise<void> {
    await this.delete(this.projectKey(projectId));
    await this.invalidateProjectQueries(projectId);
  },

  /**
   * Invalidate session cache
   */
  async invalidateSession(token: string): Promise<void> {
    await this.delete(this.sessionKey(token));
  },

  /**
   * Invalidate API key cache
   */
  async invalidateApiKey(keyHash: string): Promise<void> {
    await this.delete(this.apiKeyKey(keyHash));
  },

  /**
   * Invalidate Sigma rules cache for an organization
   */
  async invalidateSigmaRules(orgId: string): Promise<void> {
    await this.delete(this.sigmaRulesKey(orgId));
  },

  /**
   * Invalidate all settings cache
   */
  async invalidateSettings(): Promise<void> {
    await this.deletePattern(`${CACHE_PREFIX.SETTINGS}:*`);
  },

  /**
   * Clear all caches (admin function)
   */
  async clearAll(): Promise<number> {
    const patterns = Object.values(CACHE_PREFIX).map(p => `${p}:*`);
    let total = 0;
    for (const pattern of patterns) {
      total += await this.deletePattern(pattern);
    }
    // Reset counters
    cacheHits = 0;
    cacheMisses = 0;
    return total;
  },

  /**
   * Get cache statistics
   * Uses DBSIZE instead of KEYS for key count (O(1) vs O(N))
   */
  async getStats(): Promise<CacheStats> {
    const conn = getConnection();
    if (!conn) {
      return {
        hits: cacheHits,
        misses: cacheMisses,
        hitRate: 0,
        keyCount: 0,
        memoryUsage: 'not available (Redis not configured)',
      };
    }

    try {
      const info = await conn.info('memory');
      const memoryMatch = info.match(/used_memory_human:(\S+)/);
      const memoryUsage = memoryMatch ? memoryMatch[1] : 'unknown';

      // Use DBSIZE for total key count - O(1) operation
      const keyCount = await conn.dbsize();

      const total = cacheHits + cacheMisses;
      const hitRate = total > 0 ? (cacheHits / total) * 100 : 0;

      return {
        hits: cacheHits,
        misses: cacheMisses,
        hitRate: Math.round(hitRate * 100) / 100,
        keyCount,
        memoryUsage,
      };
    } catch (error) {
      console.error('[Cache] Error getting stats:', error);
      return {
        hits: cacheHits,
        misses: cacheMisses,
        hitRate: 0,
        keyCount: 0,
        memoryUsage: 'unknown',
      };
    }
  },

  /**
   * Reset hit/miss counters
   */
  resetStats(): void {
    cacheHits = 0;
    cacheMisses = 0;
  },
};

export default CacheManager;
