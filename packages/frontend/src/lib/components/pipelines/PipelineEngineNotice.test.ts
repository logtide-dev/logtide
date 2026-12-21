import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ getStorageEngine: vi.fn() }));
vi.mock('$lib/api/log-pipeline', () => ({ logPipelineAPI: { getStorageEngine: h.getStorageEngine } }));

import PipelineEngineNotice from './PipelineEngineNotice.svelte';

describe('PipelineEngineNotice', () => {
  beforeEach(() => h.getStorageEngine.mockReset());

  it('shows the notice on clickhouse', async () => {
    h.getStorageEngine.mockResolvedValue('clickhouse');
    render(PipelineEngineNotice, { organizationId: 'org-1' });
    await screen.findByTestId('pipeline-engine-notice');
    expect(screen.getByTestId('pipeline-engine-notice').textContent).toContain('ClickHouse');
  });

  it('shows the notice on mongodb', async () => {
    h.getStorageEngine.mockResolvedValue('mongodb');
    render(PipelineEngineNotice, { organizationId: 'org-1' });
    await screen.findByTestId('pipeline-engine-notice');
  });

  it('shows nothing on timescale', async () => {
    h.getStorageEngine.mockResolvedValue('timescale');
    render(PipelineEngineNotice, { organizationId: 'org-1' });
    await waitFor(() => expect(h.getStorageEngine).toHaveBeenCalled());
    expect(screen.queryByTestId('pipeline-engine-notice')).toBeNull();
  });

  it('shows nothing when the engine is unknown', async () => {
    h.getStorageEngine.mockResolvedValue(null);
    render(PipelineEngineNotice, { organizationId: 'org-1' });
    await new Promise((r) => setTimeout(r, 30));
    expect(h.getStorageEngine.mock.calls.length).toBe(1);
    expect(screen.queryByTestId('pipeline-engine-notice')).toBeNull();
  });
});
