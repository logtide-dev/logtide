// Random sample of logs for the patterns view: spread over the whole range,
// the same for the same seed, every log when there are fewer than asked, and
// honouring every filter. Sampled logs differ between engines (each hashes its
// own way), so the expectations are on properties, not on rows.

import { createHash } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { parseLogQuery } from '@logtide/shared';
import type { ConformanceContext } from '../harness.js';
import { compileLogSearch, mergeCompiledSearch } from '../../core/log-search.js';
import type { LogRecord, LogSampleParams } from '../../core/types.js';
import { createReferenceReservoir } from '../reference-engine.js';

const PROJECT = '00000000-0000-4000-8000-00000000da01';
const OTHER = '00000000-0000-4000-8000-00000000da02';
const BASE = Date.UTC(2026, 0, 7, 10);
const HOUR = 3_600_000;
const range = { from: new Date(BASE), to: new Date(BASE + HOUR - 1) };
/** 400 logs over the first 50 minutes, 200 in the last one. */
const TOTAL = 600;

/** Ids that look random, the same for every engine. */
const uuid = (n: number): string => {
  const hex = createHash('sha1').update(String(n)).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

const records: LogRecord[] = Array.from({ length: TOTAL }, (_, i) => ({
  id: uuid(i),
  time: new Date(i < 400 ? BASE + i * 7_500 : BASE + 59 * 60_000 + (i - 400) * 290),
  projectId: PROJECT,
  service: i % 3 === 0 ? 'db' : 'api',
  level: i % 5 === 0 ? 'error' : 'info',
  message: `request ${i} done`,
  metadata: {},
}));
const LONG_MESSAGE = `${'é😀'.repeat(900)} tail-marker`;

const keys = (logs: { message: string }[]): string[] => logs.map((l) => l.message).sort();
const quarter = (time: Date): number => Math.floor((time.getTime() - BASE) / (HOUR / 4));

export function describeLogSampleConformance(ctx: ConformanceContext): void {
  describe('log sample', () => {
    let seeded: Promise<void> | undefined;
    const seed = () =>
      (seeded ??= (async () => {
        const result = await ctx.subject().ingest(
          structuredClone([...records, { ...records[0], id: uuid(TOTAL), projectId: OTHER, message: LONG_MESSAGE }]),
        );
        expect(result.failed).toBe(0);
      })());
    beforeAll(() => {
      seeded = undefined;
    });

    const sample = async (params: Partial<LogSampleParams> = {}) => {
      await seed();
      return ctx.subject().sampleLogs({ projectId: PROJECT, ...range, size: 100, seed: 1, ...params });
    };

    it('LS01 fewer logs than the sample are all returned, with an exact total', async () => {
      const result = await sample({ size: 1000 });
      expect(result).toMatchObject({ total: TOTAL, exact: true, totalEstimated: false });
      expect(keys(result.logs)).toEqual(keys(records));
      const one = result.logs.find((l) => l.message === 'request 0 done')!;
      expect(one).toMatchObject({ service: 'db', level: 'error', time: new Date(BASE) });
      expect(one.id).toBeTruthy();
    });

    it('LS02 a sample comes from the whole range, not from the newest logs', async () => {
      const result = await sample();
      expect(result).toMatchObject({ total: TOTAL, exact: false });
      expect(result.logs).toHaveLength(100);
      expect(new Set(result.logs.map((l) => l.id)).size).toBe(100);
      const perQuarter = [0, 1, 2, 3].map((q) => result.logs.filter((l) => quarter(l.time) === q).length);
      // 120 logs in each of the first three quarters, 240 in the last.
      for (const n of perQuarter) expect(n).toBeGreaterThan(5);
      expect(perQuarter[3]).toBeLessThan(65);
    });

    it('LS03 the same seed gives the same sample, another seed another one', async () => {
      const first = await sample();
      expect(keys((await sample()).logs)).toEqual(keys(first.logs));
      expect(keys((await sample({ seed: 2 })).logs)).not.toEqual(keys(first.logs));
    });

    it('LS04 reading part of the range stays spread, reproducible and near the total', async () => {
      const result = await sample({ size: 50, scanLimit: 200 });
      expect(result.exact).toBe(false);
      expect(result.logs.length).toBeGreaterThanOrEqual(25);
      expect(result.total).toBeGreaterThan(TOTAL * 0.5);
      expect(result.total).toBeLessThan(TOTAL * 1.6);
      expect(new Set(result.logs.map((l) => quarter(l.time))).size).toBeGreaterThanOrEqual(3);
      expect(keys((await sample({ size: 50, scanLimit: 200 })).logs)).toEqual(keys(result.logs));
    });

    it('LS05 a filter too rare for the part read widens to the whole range', async () => {
      const parsed = parseLogQuery('~("^request 4[0-9] done$")');
      if (!parsed.ok) throw new Error(parsed.error.message);
      const params = mergeCompiledSearch({ projectId: PROJECT, ...range }, compileLogSearch(parsed.query));
      const result = await sample({ ...params, size: 100, scanLimit: 20 });
      expect(result).toMatchObject({ total: 10, exact: true, totalEstimated: false });
      expect(result.logs).toHaveLength(10);
    });

    it('LS06 every filter applies', async () => {
      const result = await sample({ size: 1000, service: 'db', level: 'error' });
      expect(result.total).toBe(40);
      expect(result.logs.every((l) => l.service === 'db' && l.level === 'error')).toBe(true);
      const text = await sample({ size: 1000, textQuery: { all: [{ kind: 'phrase', value: 'request 59' }], anyOf: [], none: [] } });
      expect(text.total).toBe(11);
    });

    it('LS07 an empty window gives nothing', async () => {
      const result = await sample({ from: new Date(BASE - 2 * HOUR), to: new Date(BASE - HOUR) });
      expect(result).toEqual({ logs: [], total: 0, exact: true, totalEstimated: false });
    });

    it('LS08 long messages are cut at 1,000 characters', async () => {
      const result = await sample({ projectId: OTHER });
      expect(Array.from(result.logs[0].message)).toHaveLength(1000);
      expect(LONG_MESSAGE.startsWith(result.logs[0].message)).toBe(true);
    });

    it('LS11 a filter sees the whole message, not the part returned', async () => {
      // The corpus of this suite has one message of 2,700 code units; its end is past the cut.
      const result = await sample({ projectId: OTHER, textQuery: { all: [{ kind: 'phrase', value: 'é😀 tail-marker' }], anyOf: [], none: [] } });
      expect(result.total).toBe(1);
      expect(result.logs[0].message).not.toContain('tail-marker');
    });

    it('LS12 every engine picks the same logs', async () => {
      const reference = await createReferenceReservoir();
      await reference.ingest(structuredClone(records));
      for (const extra of [{}, { scanLimit: 200, size: 50 }, { level: 'error' as const, size: 20 }]) {
        const expected = await reference.sampleLogs({ projectId: PROJECT, ...range, size: 100, seed: 1, ...extra });
        const actual = await sample(extra);
        expect(actual.logs.map((l) => l.id).sort()).toEqual(expected.logs.map((l) => l.id).sort());
        expect(actual.windows).toEqual(expected.windows);
      }
    });

    it('LS09 several projects share one sample', async () => {
      const result = await sample({ projectId: [PROJECT, OTHER], size: 1000 });
      expect(result.total).toBe(TOTAL + 1);
    });

    it('LS10 a bad size or seed rejects with RangeError', async () => {
      await expect(sample({ size: Number.NaN })).rejects.toBeInstanceOf(RangeError);
      await expect(sample({ seed: -1 })).rejects.toBeInstanceOf(RangeError);
      await expect(sample({ seed: 1.5 })).rejects.toBeInstanceOf(RangeError);
    });
  });
}
