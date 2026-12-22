import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/svelte';
import type { SigmaRuleTestSummary } from '@logtide/shared';
import { testFigures } from './test-figures';

const testSummaries = vi.hoisted(() => vi.fn());
vi.mock('$lib/api/sigma-testing', () => ({ sigmaTestingAPI: { testSummaries } }));

import PromoteRulesDialog from './PromoteRulesDialog.svelte';

const summary = (over: Partial<SigmaRuleTestSummary> = {}): SigmaRuleTestSummary => ({
  ruleId: 'r1',
  title: 'Finds needle',
  state: 'test',
  since: '2026-12-10T00:00:00.000Z',
  countedFrom: '2026-12-10T00:00:00.000Z',
  detections: 14,
  services: [{ service: 'web', detections: 12 }, { service: 'auth', detections: 2 }],
  lastDetectionAt: '2026-12-21T12:00:00.000Z',
  incidents: 3,
  incidentsAtLeast: false,
  ...over,
});

const props = { open: true, organizationId: 'o1', ids: ['r1'], onConfirm: vi.fn() };

beforeEach(() => testSummaries.mockReset());
afterEach(cleanup);

describe('PromoteRulesDialog', () => {
  it('shows the figures and promotes only when asked', async () => {
    testSummaries.mockResolvedValue({ summaries: [summary()] });
    const onConfirm = vi.fn().mockResolvedValue(undefined);
    const onCancel = vi.fn();
    render(PromoteRulesDialog, { ...props, onConfirm, onCancel });
    expect(await screen.findByText('web (12), auth (2)')).toBeInTheDocument();
    expect(screen.getByText('3 incidents would have been opened')).toBeInTheDocument();
    expect(testSummaries).toHaveBeenCalledWith('o1', ['r1']);
    expect(onConfirm).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole('button', { name: 'Move to production' }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalled());
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('cancelling says so', async () => {
    testSummaries.mockResolvedValue({ summaries: [summary({ detections: 0, services: [], incidents: 0 })] });
    const onCancel = vi.fn();
    render(PromoteRulesDialog, { ...props, onCancel });
    expect(await screen.findByText('It never matched in test')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(onCancel).toHaveBeenCalled());
  });

  it('an error is shown with a retry', async () => {
    testSummaries.mockRejectedValueOnce(new Error('boom'));
    testSummaries.mockResolvedValue({ summaries: [summary()] });
    render(PromoteRulesDialog, props);
    expect(await screen.findByRole('alert')).toHaveTextContent('The figures could not be loaded: boom');
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('web (12), auth (2)')).toBeInTheDocument();
  });
});

describe('what a rule did in test', () => {
  const now = Date.parse('2026-12-22T00:00:00.000Z');

  it('does not say never when older matches were dropped', () => {
    const old = summary({ since: '2026-10-01T00:00:00.000Z', detections: 0 });
    expect(testFigures(old, now)).toMatchObject({ inTest: 'For 82 days', matches: 'No match in the last 30 days' });
  });

  it('says when the incidents are a floor', () => {
    expect(testFigures(summary({ incidentsAtLeast: true }), now).incidents).toBe(
      'At least 3 incidents would have been opened',
    );
  });
});
