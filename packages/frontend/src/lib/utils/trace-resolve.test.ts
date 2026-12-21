import { describe, it, expect, vi } from 'vitest';

vi.mock('$lib/api/traces', () => ({ tracesAPI: { getTrace: vi.fn() } }));

import { resolveTraceProject, isPlausibleTraceId } from './trace-resolve';

const TID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

describe('isPlausibleTraceId', () => {
  it('accepts hex ids', () => {
    expect(isPlausibleTraceId(TID)).toBe(true);
    expect(isPlausibleTraceId(TID.toUpperCase())).toBe(true);
  });
  it('rejects route words and junk', () => {
    for (const bad of ['service-map', 'compare', 'conversations', '', 'zzzz', 'a1b2', TID + 'x']) {
      expect(isPlausibleTraceId(bad)).toBe(false);
    }
  });
});

describe('resolveTraceProject', () => {
  it('returns the first project that has the trace', async () => {
    const fetchTrace = vi.fn(async (_t: string, pid: string) => {
      if (pid === 'p2' || pid === 'p3') return { trace_id: 't' };
      throw new Error('404');
    });
    expect(await resolveTraceProject(TID, ['p1', 'p2', 'p3'], fetchTrace)).toBe('p2');
    expect(fetchTrace).toHaveBeenCalledTimes(2);
  });

  it('returns null when no candidate has it', async () => {
    const fetchTrace = vi.fn(async () => {
      throw new Error('404');
    });
    expect(await resolveTraceProject(TID, ['p1', 'p2'], fetchTrace)).toBeNull();
  });

  it('never looks up an id that is not hex', async () => {
    const fetchTrace = vi.fn(async () => ({ services: [] }));
    expect(await resolveTraceProject('service-map', ['p1'], fetchTrace)).toBeNull();
    expect(fetchTrace).not.toHaveBeenCalled();
  });

  it('returns null without candidates', async () => {
    const fetchTrace = vi.fn();
    expect(await resolveTraceProject(TID, [], fetchTrace)).toBeNull();
    expect(fetchTrace).not.toHaveBeenCalled();
  });

  it('a rejected lookup does not abort the scan', async () => {
    const fetchTrace = vi.fn(async (_t: string, pid: string) => {
      if (pid === 'p1') throw new Error('boom');
      return { ok: true };
    });
    expect(await resolveTraceProject(TID, ['p1', 'p2'], fetchTrace)).toBe('p2');
  });

  it('stops after 20 candidates', async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `p${i}`);
    const fetchTrace = vi.fn(async () => {
      throw new Error('404');
    });
    expect(await resolveTraceProject(TID, ids, fetchTrace)).toBeNull();
    expect(fetchTrace).toHaveBeenCalledTimes(20);
  });

  it('skips duplicate candidates', async () => {
    const fetchTrace = vi.fn(async () => {
      throw new Error('404');
    });
    await resolveTraceProject(TID, ['p1', 'p1', '', 'p2'], fetchTrace);
    expect(fetchTrace).toHaveBeenCalledTimes(2);
  });
});
