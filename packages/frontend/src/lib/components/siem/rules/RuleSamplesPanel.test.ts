import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/svelte';
import type { SigmaRuleSample } from '@logtide/shared';

const api = vi.hoisted(() => ({
  listSamples: vi.fn(),
  addSample: vi.fn(),
  runSamples: vi.fn(),
  updateSample: vi.fn(),
  deleteSample: vi.fn(),
}));

vi.mock('$lib/api/sigma-testing', () => ({ sigmaTestingAPI: api }));
vi.mock('$lib/stores/toast', () => ({
  toastStore: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

import RuleSamplesPanel from './RuleSamplesPanel.svelte';

/** As GET /rules/:id/samples answers. */
function sample(over: Partial<SigmaRuleSample> = {}): SigmaRuleSample {
  return {
    id: 's1',
    ruleId: 'r1',
    projectId: 'p1',
    name: 'hit',
    log: { message: 'a needle' },
    shouldMatch: true,
    lastMatched: true,
    lastError: null,
    lastCheckedAt: '2026-12-22T10:00:00.000Z',
    passed: true,
    createdBy: 'u1',
    createdAt: '2026-12-22T09:00:00.000Z',
    ...over,
  };
}

const props = { organizationId: 'o1', ruleId: 'r1', canManage: true };

beforeEach(() => {
  Object.values(api).forEach((m) => m.mockReset());
  api.listSamples.mockResolvedValue({ samples: [sample()], max: 20 });
});
afterEach(cleanup);

describe('RuleSamplesPanel', () => {
  it('tells expected, unexpected and not tried apart', async () => {
    api.listSamples.mockResolvedValue({
      max: 20,
      samples: [
        sample(),
        sample({ id: 's2', name: 'miss', shouldMatch: false, passed: false }),
        sample({ id: 's3', name: 'later', lastMatched: null, lastCheckedAt: null, passed: null }),
        sample({
          id: 's4', name: 'slow', lastMatched: null, passed: false,
          lastError: 'Not tried: the samples before it took too long',
        }),
        sample({ id: 's5', name: 'broken', lastMatched: null, passed: false, lastError: 'Too many comparisons.' }),
      ],
    });
    render(RuleSamplesPanel, props);
    expect(await screen.findByText('As expected: matched')).toBeInTheDocument();
    expect(screen.getByText('Unexpected: matched')).toBeInTheDocument();
    expect(screen.getAllByText('Not tried yet')).toHaveLength(2);
    expect(screen.getByText('Could not be evaluated')).toBeInTheDocument();
    expect(screen.getByText('1 of 5 sample logs does not behave as expected.')).toBeInTheDocument();
    expect(screen.getByText('5 of 20 saved')).toBeInTheDocument();
  });

  it('adds a pasted log with its expectation', async () => {
    api.addSample.mockResolvedValue({ sample: sample({ id: 's2' }) });
    render(RuleSamplesPanel, props);
    await fireEvent.click(await screen.findByRole('button', { name: 'Paste a log' }));
    await fireEvent.input(screen.getByLabelText('Log, as text or JSON'), { target: { value: '{"message":"hay"}' } });
    await fireEvent.click(screen.getByRole('radio', { name: 'The rule must not match it' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Save sample' }));
    await waitFor(() => expect(api.listSamples).toHaveBeenCalledTimes(2));
    expect(api.addSample).toHaveBeenCalledWith('r1', 'o1', { log: '{"message":"hay"}', shouldMatch: false });
  });

  it('tries unsaved edits without touching the saved outcomes', async () => {
    api.runSamples.mockResolvedValue({ samples: [sample({ lastMatched: false, passed: false })] });
    render(RuleSamplesPanel, { ...props, draftYaml: 'title: draft' });
    await fireEvent.click(await screen.findByRole('button', { name: 'Try on unsaved edits' }));
    expect(api.runSamples).toHaveBeenCalledWith('r1', 'o1', 'title: draft');
    expect(await screen.findByText('Unexpected: no match')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Show the saved outcomes' }));
    expect(screen.getByText('As expected: matched')).toBeInTheDocument();
  });

  it('changes and deletes a sample', async () => {
    api.updateSample.mockResolvedValue({ sample: sample({ shouldMatch: false }) });
    api.deleteSample.mockResolvedValue(undefined);
    render(RuleSamplesPanel, props);
    await fireEvent.click(await screen.findByRole('button', { name: 'Expect no match from sample: hit' }));
    await waitFor(() => expect(api.updateSample).toHaveBeenCalledWith('r1', 's1', 'o1', { shouldMatch: false }));
    await fireEvent.click(screen.getByRole('button', { name: 'Delete sample: hit' }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Delete sample' }));
    await waitFor(() => expect(api.deleteSample).toHaveBeenCalledWith('r1', 's1', 'o1'));
  });

  it('a member reads and tries, and sees no button to change', async () => {
    render(RuleSamplesPanel, { ...props, canManage: false });
    expect(await screen.findByRole('button', { name: 'Try on the saved rule' })).toBeInTheDocument();
    for (const name of [/Paste a log/, /Delete sample/, /Expect/, /Make an exception/]) {
      expect(screen.queryByRole('button', { name })).toBeNull();
    }
  });

  it('an error is not an empty list, and a 429 says to try again', async () => {
    api.listSamples.mockRejectedValue(Object.assign(new Error('Too Many Requests'), { status: 429 }));
    render(RuleSamplesPanel, props);
    expect(await screen.findByText('Could not load sample logs')).toBeInTheDocument();
    expect(screen.getByText('Too many requests, try again in a moment')).toBeInTheDocument();
    expect(screen.queryByText(/No sample logs yet/)).toBeNull();
  });
});
