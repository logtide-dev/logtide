// What the ingestion pipeline hands to the storage, stored and read back. The
// records are fixtures/pipeline-records.ts: the backend test
// (ingestion-pipeline.test.ts) holds that its pipeline and masking produce
// exactly them, and these cases that every engine keeps them as they are.

import { describe, expect, it } from 'vitest';
import type { IReservoir } from '../../core/reservoir-interface.js';
import type { LogLevel, LogRecord } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';
import { PIPELINE_RECORDS } from '../fixtures/pipeline-records.js';

const PROJECT = '00000000-0000-4000-8000-0000000f1b01';
const AT = Date.parse('2026-03-10T10:00:00.000Z');

const records: LogRecord[] = PIPELINE_RECORDS.map((f, i) => ({
  time: new Date(AT + i * 1000),
  projectId: PROJECT,
  service: f.service,
  level: f.level as LogLevel,
  message: f.message,
  metadata: f.metadata as Record<string, unknown>,
  ...(f.traceId ? { traceId: f.traceId } : {}),
}));

const stored = (log: { message: string; service: string; level: string; metadata?: unknown; traceId?: string }) => ({
  message: log.message,
  service: log.service,
  level: log.level,
  metadata: log.metadata,
  traceId: log.traceId ?? null,
});

export function describePipelineRecordsConformance(ctx: ConformanceContext): void {
  describe('pipeline records', () => {
    it('PR01 keeps fields, masked values and ids of records made by a pipeline', async () => {
      const subject = ctx.subject() as ReturnType<ConformanceContext['subject']> & Pick<IReservoir, 'ingestReturning'>;
      // The reference engine only takes records: give it the ids an engine would answer with.
      const ids = records.map((_, i) => `00000000-0000-4000-8000-0000000f1c0${i}`);
      let returned = ids;
      if (ctx.engine === 'reference') {
        await subject.ingest(records.map((r, i) => ({ ...structuredClone(r), id: ids[i] })));
      } else {
        const result = await subject.ingestReturning(structuredClone(records));
        expect(result.failed).toBe(0);
        // Identifiers are tied to logs by position: the rows come back in the order sent.
        expect(result.rows.map((r) => r.message)).toEqual(records.map((r) => r.message));
        returned = result.rows.map((r) => r.id);
      }

      const read = await subject.query({
        projectId: PROJECT,
        from: new Date(AT - 1000),
        to: new Date(AT + 60_000),
        sortOrder: 'asc',
        limit: 50,
      });
      expect(read.logs.map(stored)).toEqual(records.map(stored));
      expect(read.logs.map((l) => l.id)).toEqual(returned);
    });
  });
}
