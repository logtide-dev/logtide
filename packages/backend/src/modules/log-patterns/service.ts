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
import { runPatterns } from './run.js';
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

async function samplePeriod(filter: Filter): Promise<PatternPeriod> {
  const sample = await reservoir.sampleLogs({ ...filter, size: LOG_SAMPLE_SIZE, seed: SEED });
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
  };
}

export class LogPatternsService {
  /** Throws LogQueryError, ExplorerParamError, RegexNotSupportedError, QueryTimeoutError or PatternsBusyError. */
  async getPatterns(params: PatternQueryParams): Promise<PatternsResponse> {
    const { compare, compareFrom, compareTo, ...search } = params;
    const { filter } = await queryService.prepare(search);
    const window = comparisonWindow(filter.from, filter.to, { compare, compareFrom, compareTo });
    // Through prepare again, so a hook that narrows the window narrows this one too.
    const other = window
      ? (await queryService.prepare({ ...search, from: window.from, to: window.to })).filter
      : undefined;

    const projects = Array.isArray(filter.projectId) ? [...filter.projectId] : filter.projectId;
    const cacheKey = CacheManager.queryKey(projects, {
      kind: 'patterns',
      organizationId: context.currentOrNull()?.organizationId ?? null,
      filter: JSON.stringify(filter),
      comparison: other ? JSON.stringify(other) : null,
    });
    const cached = await CacheManager.get<PatternsResponse>(cacheKey);
    if (cached && Array.isArray(cached.patterns)) return cached;

    const current = await samplePeriod(filter);
    let previous: PatternPeriod | undefined;
    let tooSlow = false;
    if (other && current.logs.length > 0) {
      try {
        previous = await samplePeriod(other);
      } catch (err) {
        // The patterns of this period are still worth showing.
        if (!(err instanceof QueryTimeoutError)) throw err;
        tooSlow = true;
      }
    }

    const result = await runPatterns({ current, previous, engine: STORAGE_ENGINE });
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
              from: other.from.toISOString(),
              to: other.to.toISOString(),
            },
          }
        : {}),
    };
    if (!tooSlow) await CacheManager.set(cacheKey, response, CACHE_SECONDS);
    return response;
  }
}

export const logPatternsService = new LogPatternsService();
