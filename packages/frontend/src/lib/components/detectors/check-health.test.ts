import { describe, it, expect, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ volumeStatus: vi.fn() }));
vi.mock('$lib/api/detectors', () => ({ detectorsAPI: h }));

import VolumeStatus from './VolumeStatus.svelte';

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

const show = (lastPassAt: string | null, lastReceivingAt: string | null, startedMinutesAgo = 600, state = 'production') => {
  h.volumeStatus.mockResolvedValue({
    services: [
      { projectId: 'p1', projectName: 'Shop', service: 'api', status: 'watching', readyAt: null, silence: 'told', open: [], delayMinutes: 0 },
    ],
    hold: null,
    unreadableSince: null,
    lastPassAt,
    lastReceivingAt,
    retention: { days: 90, shorterThanHistory: false },
  });
  render(VolumeStatus, { organizationId: 'org-1', detector: { id: 'd1', state, updatedAt: ago(startedMinutesAgo) } as never });
  return waitFor(() => expect(screen.getByText('api')).toBeInTheDocument());
};

describe('is the volume detector really checking', () => {
  it('says when it last did and raises nothing when all is well', async () => {
    await show(ago(12), ago(1));
    expect(screen.getByText(/Last checked/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('Watching, nothing unusual')).toBeInTheDocument();
  });

  it('waits for a detector just made, and warns if it is never checked', async () => {
    await show(null, ago(1), 2);
    expect(screen.getByText(/Not checked yet/)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('warns about one never checked long after it was switched on', async () => {
    await show(null, ago(1), 120);
    expect(screen.getByRole('alert')).toHaveTextContent('never been checked');
  });

  it('warns once when the checks are late, whatever else is missing', async () => {
    await show(ago(50), ago(90));
    expect(screen.getAllByRole('alert')).toHaveLength(1);
    expect(screen.getByRole('alert')).toHaveTextContent(/checks have stopped.*Since/);
    expect(screen.getByText('Nothing unusual when last judged')).toBeInTheDocument();
  });

  it('says why and since when a stretch is not judged', async () => {
    await show(ago(5), ago(40));
    expect(screen.getByRole('alert')).toHaveTextContent(/no sign that logs can be received.*Since/);
  });

  it('says nothing of checks for a detector that is off', async () => {
    await show(ago(5000), ago(1), 600, 'off');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByText(/Last checked/)).not.toBeInTheDocument();
  });
});
