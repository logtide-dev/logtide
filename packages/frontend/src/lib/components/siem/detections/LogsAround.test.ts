import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import type { DetectionEvent } from '@logtide/shared';
import LogsAround from './LogsAround.svelte';

const h = vi.hoisted(() => ({ context: vi.fn() }));
vi.mock('$lib/api/logs', () => ({ logsAPI: { getLogContext: h.context } }));

const log = (id: string, time: string) => ({ id, time, projectId: 'p1', service: 'nginx', level: 'error', message: id });

describe('LogsAround', () => {
  it('asks for the nearest logs of the service and says what time they cover', async () => {
    h.context.mockResolvedValue({
      before: [log('before', '2026-12-22T20:49:27Z')],
      current: log('here', '2026-12-22T22:55:26Z'),
      after: [],
      applied: { service: 'nginx', hostname: null },
    });
    render(LogsAround, { detection: { logId: 'here', projectId: 'p1', time: '2026-12-22T22:55:26Z' } as unknown as DetectionEvent });
    const note = await screen.findByText(/The nearest logs of nginx, from/);
    expect(note.querySelectorAll('time')).toHaveLength(2);
    expect(h.context).toHaveBeenCalledWith(expect.objectContaining({ sameService: true, logId: 'here', before: 5, after: 5 }));
  });
});
