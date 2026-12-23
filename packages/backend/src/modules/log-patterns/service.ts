// Patterns of a log search: a random sample of the period (and of the period it
// is compared with) through the same filters, hooks and tenancy as the search,
// grouped on a worker thread and cached briefly per organization. Nothing is
// stored, and the messages are the stored ones: what was masked stays masked.

import { context } from '@logtide/shared/context';
import { LOG_SAMPLE_SIZE, QueryTimeoutError } from '@logtide/reservoir';
import { CacheManager } from '../../utils/cache.js';
import { reservoir } from '../../database/reservoir.js';
import { STORAGE_ENGINE } from '../../database/storage-config.js';
import { ExplorerParamError } from '../query/explorer-params.js';
import { queryService, type LogQueryParams } from '../query/service.js';
import { db } from '../../database/index.js';
import { PatternsCancelledError, runPatterns, withPatternSlot } from './run.js';
import type { PatternPeriod, PatternsResult } from './types.js';

export const PATTERN_COMPARISONS = ['previous', 'day', 'week', 'custom'] as const;
export type PatternComparison = (typeof PATTERN_COMPARISONS)[number];

export interface PatternQueryParams extends LogQueryParams {
  compare?: PatternComparison;
  compareFrom?: Date;
  compareTo?: Date;
}

export interface PatternsResponse extends PatternsResult {
  from: string;
  to: string;
}

const CACHE_SECONDS = 60;
/** All the reads of one request together; the grouping has its own 5 seconds. */
const READ_LIMIT_MS = 25_000;
/** The same search always samples the same way. */
const SEED = 1;
const DAY_MS = 86_400_000;
const SHIFTS = { day: DAY_MS, week: 7 * DAY_MS };
const MAX_COMPARE_MS = 31 * DAY_MS;

/** The window the search is compared with, for the window it covers. */
export function comparisonWindow(
  from: Date,
  to: Date,
  params: Pick<PatternQueryParams, 'compare' | 'compareFrom' | 'compareTo'>,
): { from: Date; to: Date } | undefined {
  const { compare, compareFrom, compareTo } = params;
  if (!compare) return undefined;
  const span = to.getTime() - from.getTime();
  if (compare === 'custom') {
    if (!compareFrom || !compareTo || compareFrom >= compareTo) {
      throw new ExplorerParamError('Pick a start and an end to compare with');
    }
    if (compareTo.getTime() - compareFrom.getTime() > MAX_COMPARE_MS) {
      throw new ExplorerParamError('The compared range can be at most 31 days');
    }
    return { from: compareFrom, to: compareTo };
  }
  if (compare === 'previous') {
    return { from: new Date(from.getTime() - span - 1), to: new Date(from.getTime() - 1) };
  }
  // Windows longer than the shift would overlap: a log on both sides.
  if (span > SHIFTS[compare]) {
    throw new ExplorerParamError(
      compare === 'day'
        ? 'Pick a range of 24 hours or less to compare with yesterday'
        : 'Pick a range of 7 days or less to compare with last week',
    );
  }
  return { from: new Date(from.getTime() - SHIFTS[compare]), to: new Date(to.getTime() - SHIFTS[compare]) };
}

type Filter = Awaited<ReturnType<typeof queryService.prepare>>['filter'];

async function samplePeriod(filter: Filter, timeoutMs: number): Promise<PatternPeriod> {
  const sample = await reservoir.sampleLogs({ ...filter, size: LOG_SAMPLE_SIZE, seed: SEED, timeoutMs });
  return {
    logs: sample.logs.map((log) => ({
      id: log.id,
      time: log.time.getTime(),
      service: log.service,
      level: log.level,
      message: log.message,
    })),
    total: sample.total,
    exact: sample.exact,
    totalEstimated: sample.totalEstimated,
    from: filter.from.getTime(),
    to: filter.to.getTime(),
    ...(sample.windows ? { windows: sample.windows } : {}),
  };
}

/**
 * Whether every project has data from before `from`: a period reaching back
 * past the first log or the retention limit holds only part of what happened,
 * and comparing with it shows rises that are not there.
 */
async function dataReachesBack(projectIds: string[], from: Date, left: () => number): Promise<boolean> {
  const projects = await db
    .selectFrom('projects')
    .innerJoin('organizations', 'organizations.id', 'projects.organization_id')
    .select(['projects.id', 'organizations.retention_days'])
    .where('projects.id', 'in', projectIds)
    .execute();
  if (projects.length < projectIds.length) return false;
  for (const project of projects) {
    const limit = new Date(Date.now() - project.retention_days * DAY_MS);
    if (from <= limit) return false;
    left();
    const older = await reservoir.query({ projectId: project.id, from: limit, to: from, toExclusive: true, limit: 1 });
    if (older.logs.length === 0) return false;
  }
  return true;
}

export class LogPatternsService {
  /**
   * Throws LogQueryError, ExplorerParamError, RegexNotSupportedError,
   * QueryTimeoutError, PatternsBusyError or PatternsCancelledError.
   */
  async getPatterns(params: PatternQueryParams, { signal }: { signal?: AbortSignal } = {}): Promise<PatternsResponse> {
    const { compare, compareFrom, compareTo, ...search } = params;
    const { filter } = await queryService.prepare(search);
    const window = comparisonWindow(filter.from, filter.to, { compare, compareFrom, compareTo });
    // Through prepare again, so a hook that narrows the window narrows this one too.
    const other = window
      ? (await queryService.prepare({ ...search, from: window.from, to: window.to })).filter
      : undefined;

    const projects = Array.isArray(filter.projectId) ? [...filter.projectId] : filter.projectId;
    const organizationId = context.currentOrNull()?.organizationId ?? null;
    const cacheKey = CacheManager.queryKey(projects, {
      kind: 'patterns',
      organizationId,
      filter: JSON.stringify(filter),
      comparison: other ? JSON.stringify(other) : null,
    });
    const read = async (): Promise<PatternsResponse | undefined> => {
      const cached = await CacheManager.get<PatternsResponse>(cacheKey);
      return cached && Array.isArray(cached.patterns) ? cached : undefined;
    };
    const cached = await read();
    if (cached) return cached;

    const owner = organizationId ?? [filter.projectId].flat().join();
    return withPatternSlot({ owner, signal }, async () => {
      // The same search may have finished while this one waited.
      const done = await read();
      if (done) return done;

      const deadline = performance.now() + READ_LIMIT_MS;
      const left = (): number => {
        if (signal?.aborted) throw new PatternsCancelledError();
        const ms = deadline - performance.now();
        if (ms <= 0) throw new QueryTimeoutError(READ_LIMIT_MS);
        return ms;
      };
      const current = await samplePeriod(filter, left());
      let previous: PatternPeriod | undefined;
      let tooSlow = false;
      if (other && window) {
        try {
          previous = await samplePeriod(other, left());
          previous.partial =
            other.from.getTime() > window.from.getTime() ||
            !(await dataReachesBack([other.projectId].flat() as string[], window.from, left));
        } catch (err) {
          // The patterns of this period are still worth showing.
          if (!(err instanceof QueryTimeoutError) || current.logs.length === 0) throw err;
          previous = undefined;
          tooSlow = true;
        }
      }

      if (signal?.aborted) throw new PatternsCancelledError();
      const result = await runPatterns({ current, previous, engine: STORAGE_ENGINE }, { signal });
      const response: PatternsResponse = {
        ...result,
        from: filter.from.toISOString(),
        to: filter.to.toISOString(),
        ...(tooSlow && other
          ? {
              comparison: {
                status: 'incomplete' as const,
                sampled: 0,
                total: 0,
                totalEstimated: false,
                exact: false,
                windowed: false,
                partial: false,
                from: other.from.toISOString(),
                to: other.to.toISOString(),
              },
            }
          : {}),
      };
      if (!tooSlow) await CacheManager.set(cacheKey, response, CACHE_SECONDS);
      return response;
    });
  }
}

export const logPatternsService = new LogPatternsService();
