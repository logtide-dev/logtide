// Sessions conformance (orchestrator ruling, plan D6): logs in range with a
// non-empty session id grouped by session, the optional service filter
// applied to events first, the byte-order smallest service per session,
// errors = error + critical, order last event desc then session id byte
// order, and cursors that continue strictly after the last row.

import { describe, expect, it } from 'vitest';
import type { LogRecord, ListSessionsParams, ListSessionsResult } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';
import { CONFORMANCE_BASE, PROJECT_A, PROJECT_B, SESSION_IDS, WINDOW, minutes } from '../corpus.js';

type SessionRow = [session: string, service: string, firstT: number, lastT: number, eventCount: number, errorCount: number];

/** Multi-project cases: their own two projects (X sorts before Y in byte order), seeded on first use. */
const PROJECT_X = '00000000-0000-4000-8000-0000000005e1';
const PROJECT_Y = '00000000-0000-4000-8000-0000000005e2';
const MP_SESSIONS = Object.freeze({
  SHARED: '00000000-0000-4000-8000-00000000d001',
  SOLO: '00000000-0000-4000-8000-00000000d002',
  ZETA: '00000000-0000-4000-8000-00000000d003',
});
const MP_LOGS: LogRecord[] = [
  { project: PROJECT_X, t: 1, level: 'info' as const, sessionId: MP_SESSIONS.SHARED },
  { project: PROJECT_X, t: 3, level: 'error' as const, sessionId: MP_SESSIONS.SHARED },
  { project: PROJECT_Y, t: 3, level: 'info' as const, sessionId: MP_SESSIONS.SHARED },
  { project: PROJECT_Y, t: 2, level: 'info' as const, sessionId: MP_SESSIONS.SOLO },
  { project: PROJECT_X, t: 3, level: 'info' as const, sessionId: MP_SESSIONS.ZETA },
].map((row, i) => ({
  time: minutes(row.t),
  projectId: row.project,
  service: 'web',
  level: row.level,
  message: `session event ${i}`,
  metadata: {},
  sessionId: row.sessionId,
}));

const SESSION_NAMES = new Map<string, string>([
  ...Object.entries(SESSION_IDS).map(([name, id]): [string, string] => [id, name]),
  ...Object.entries(MP_SESSIONS).map(([name, id]): [string, string] => [id, name]),
]);
const PROJECT_NAMES = new Map<string, string>([[PROJECT_A, 'A'], [PROJECT_B, 'B'], [PROJECT_X, 'X'], [PROJECT_Y, 'Y']]);
const t = (d: Date): number => (d.getTime() - CONFORMANCE_BASE.getTime()) / 60_000;

function rowsOf(result: ListSessionsResult): SessionRow[] {
  return result.sessions.map((s) => [
    SESSION_NAMES.get(s.sessionId) ?? `UNKNOWN:${s.sessionId}`, s.service, t(s.firstEvent), t(s.lastEvent), s.eventCount, s.errorCount,
  ]);
}

/** `[project, session]` names of each row, in order. */
function keysOf(result: ListSessionsResult): [string, string][] {
  return result.sessions.map((s) => [
    PROJECT_NAMES.get(s.projectId) ?? `UNKNOWN:${s.projectId}`,
    SESSION_NAMES.get(s.sessionId) ?? `UNKNOWN:${s.sessionId}`,
  ]);
}

export function describeSessionsConformance(ctx: ConformanceContext): void {
  describe('sessions', () => {
    const list = (params: Partial<ListSessionsParams>) =>
      ctx.subject().listSessions({ projectId: PROJECT_A, ...WINDOW, limit: 10, ...params });

    let seeded: Promise<void> | null = null;
    const seedMultiProject = (): Promise<void> => {
      seeded ??= (async () => {
        const result = await ctx.subject().ingest(MP_LOGS.map((l) => structuredClone(l)));
        expect(result.failed).toBe(0);
      })();
      return seeded;
    };

    it('SE01 every session of the window, most recent first', async () => {
      const result = await list({});
      expect(rowsOf(result)).toEqual([
        ['SESS4', 'api', 21, 24, 2, 0],
        ['SESS1', 'api', 16, 17, 2, 1],
        ['SESS2', 'api', 8, 12, 3, 1],
        ['SESS3', 'api', 7, 7, 1, 1],
      ]);
      expect(result.nextCursor).toBeUndefined();
    });

    it('SE02 a cursor continues strictly after the last row', async () => {
      const first = await list({ limit: 2 });
      expect(rowsOf(first).map(([s]) => s)).toEqual(['SESS4', 'SESS1']);
      expect(typeof first.nextCursor).toBe('string');
      const second = await list({ limit: 2, cursor: first.nextCursor });
      expect(rowsOf(second)).toEqual([
        ['SESS2', 'api', 8, 12, 3, 1],
        ['SESS3', 'api', 7, 7, 1, 1],
      ]);
      expect(second.nextCursor).toBeUndefined();
    });

    it('SE03 a full last page has no cursor', async () => {
      const result = await list({ limit: 4 });
      expect(result.sessions).toHaveLength(4);
      expect(result.nextCursor).toBeUndefined();
    });

    it('SE04 the service filter applies to events before grouping', async () => {
      expect(rowsOf(await list({ service: 'auth' }))).toEqual([['SESS2', 'auth', 8, 9, 2, 1]]);
    });

    it('SE05 a service seen in one event of a session', async () => {
      expect(rowsOf(await list({ service: 'search' }))).toEqual([['SESS4', 'search', 24, 24, 1, 0]]);
    });

    it('SE06 a narrower window regroups the sessions', async () => {
      expect(rowsOf(await list({ from: minutes(10), to: minutes(20) }))).toEqual([
        ['SESS1', 'api', 16, 17, 2, 1],
        ['SESS2', 'api', 12, 12, 1, 0],
      ]);
    });

    it('SE07 ties on the last event are broken by session id byte order', async () => {
      const first = await list({ projectId: PROJECT_B, limit: 1 });
      expect(rowsOf(first)).toEqual([['SESS8', 'api', 5, 5, 1, 0]]);
      expect(typeof first.nextCursor).toBe('string');
      const second = await list({ projectId: PROJECT_B, limit: 1, cursor: first.nextCursor });
      expect(rowsOf(second)).toEqual([['SESS9', 'api', 5, 5, 1, 1]]);
      expect(second.nextCursor).toBeUndefined();
    });

    it('SE08 an invalid cursor rejects with RangeError', async () => {
      await expect(list({ cursor: 'not a cursor' })).rejects.toBeInstanceOf(RangeError);
    });

    it('SE09 hasSessions ignores empty session ids and other windows', async () => {
      const subject = ctx.subject();
      expect(await subject.hasSessions({ projectId: PROJECT_A, ...WINDOW })).toBe(true);
      expect(await subject.hasSessions({ projectId: PROJECT_A, from: minutes(1), to: minutes(6) })).toBe(false);
      expect(await subject.hasSessions({ projectId: PROJECT_A, from: minutes(25), to: minutes(120) })).toBe(false);
      expect(await subject.hasSessions({ projectId: PROJECT_B, ...WINDOW })).toBe(true);
    });

    it('SE10 several projects: every session of each, carrying its project', async () => {
      const result = await list({ projectId: [PROJECT_A, PROJECT_B] });
      expect(keysOf(result)).toEqual([
        ['A', 'SESS4'], ['A', 'SESS1'], ['A', 'SESS2'], ['A', 'SESS3'], ['B', 'SESS8'], ['B', 'SESS9'],
      ]);
      expect(rowsOf(result).slice(0, 4)).toEqual(rowsOf(await list({})));
      expect(result.nextCursor).toBeUndefined();
      const single = await list({});
      expect(single.sessions.every((s) => s.projectId === PROJECT_A)).toBe(true);
      expect(await list({ projectId: [PROJECT_A] })).toEqual(single);
      expect(await list({ projectId: [PROJECT_A, PROJECT_A] })).toEqual(single);
    });

    it('SE11 the same session id in two projects is two sessions, ties broken by project id', async () => {
      await seedMultiProject();
      const both = await list({ projectId: [PROJECT_Y, PROJECT_X] });
      expect(keysOf(both)).toEqual([['X', 'SHARED'], ['Y', 'SHARED'], ['X', 'ZETA'], ['Y', 'SOLO']]);
      expect(rowsOf(both)).toEqual([
        ['SHARED', 'web', 1, 3, 2, 1],
        ['SHARED', 'web', 3, 3, 1, 0],
        ['ZETA', 'web', 3, 3, 1, 0],
        ['SOLO', 'web', 2, 2, 1, 0],
      ]);
      expect(keysOf(await list({ projectId: PROJECT_X }))).toEqual([['X', 'SHARED'], ['X', 'ZETA']]);
      expect(rowsOf(await list({ projectId: PROJECT_Y }))).toEqual([['SHARED', 'web', 3, 3, 1, 0], ['SOLO', 'web', 2, 2, 1, 0]]);
    });

    it('SE12 a cursor over several projects continues after the project of the last row', async () => {
      await seedMultiProject();
      const seen: [string, string][] = [];
      let cursor: string | undefined;
      for (let page = 0; page < 6; page++) {
        const result = await list({ projectId: [PROJECT_X, PROJECT_Y], limit: 1, cursor });
        seen.push(...keysOf(result));
        cursor = result.nextCursor;
        if (!cursor) break;
      }
      expect(seen).toEqual([['X', 'SHARED'], ['Y', 'SHARED'], ['X', 'ZETA'], ['Y', 'SOLO']]);
      expect(cursor).toBeUndefined();
    });

    it('SE13 a cursor without a project (before 1.9.3) rejects with RangeError', async () => {
      const legacy = Buffer.from(JSON.stringify({ t: minutes(17).toISOString(), s: SESSION_IDS.SESS1 }), 'utf8').toString('base64url');
      await expect(list({ cursor: legacy })).rejects.toBeInstanceOf(RangeError);
      await expect(list({ projectId: [PROJECT_A, PROJECT_B], cursor: legacy })).rejects.toBeInstanceOf(RangeError);
    });

    it('SE14 an empty project list rejects with RangeError', async () => {
      await expect(list({ projectId: [] })).rejects.toBeInstanceOf(RangeError);
      await expect(list({ projectId: [PROJECT_A, ''] })).rejects.toBeInstanceOf(RangeError);
    });
  });
}
