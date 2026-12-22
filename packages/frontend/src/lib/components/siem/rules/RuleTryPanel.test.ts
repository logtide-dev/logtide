import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/svelte';
import { prefillFromMatch, prefillFromSample } from './exception-prefill';

const h = vi.hoisted(() => ({
  previewRule: vi.fn(),
  createException: vi.fn(),
  listSamples: vi.fn(),
  addSample: vi.fn(),
}));

vi.mock('$lib/api/sigma', () => ({
  sigmaAPI: { previewRule: h.previewRule, createException: h.createException },
}));
vi.mock('$lib/api/sigma-testing', () => ({
  sigmaTestingAPI: { listSamples: h.listSamples, addSample: h.addSample },
}));
vi.mock('$lib/stores/toast', () => ({
  toastStore: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
}));

import RuleTryPanel from './RuleTryPanel.svelte';

const match = {
  id: 'log-1',
  time: '2026-12-22T09:00:00.000Z',
  projectId: 'p1',
  service: 'web',
  level: 'error',
  message: 'a needle',
  matchedFields: { message: 'a needle' },
  entities: [
    { type: 'ip' as const, value: '10.0.0.2' },
    { type: 'ip' as const, value: '203.0.113.9' },
    { type: 'user' as const, value: 'bob' },
  ],
};

const props = { organizationId: 'o1', ruleId: 'r1', ruleTitle: 'Finds needle', canManage: true };

async function preview() {
  await fireEvent.click(screen.getByRole('button', { name: 'Run preview' }));
  await screen.findAllByText('a needle');
}

beforeEach(() => {
  Object.values(h).forEach((m) => m.mockReset());
  h.listSamples.mockResolvedValue({ samples: [], max: 20 });
  h.previewRule.mockResolvedValue({
    range: '24h', from: '2026-12-21T00:00:00.000Z', to: '2026-12-22T00:00:00.000Z', scanned: 3, matches: 1,
    suppressed: 0, truncated: false, truncatedReason: null, scannedFrom: '2026-12-21T00:00:00.000Z',
    samples: [match],
  });
});
afterEach(cleanup);

describe('RuleTryPanel', () => {
  it('saves a match as a sample, by the id of its log', async () => {
    h.addSample.mockResolvedValue({ sample: {} });
    render(RuleTryPanel, props);
    await preview();
    await fireEvent.click(screen.getByRole('button', { name: 'Sample: must not match' }));
    expect(h.addSample).toHaveBeenCalledWith('r1', 'o1', { logId: 'log-1', projectId: 'p1', shouldMatch: false });
    await waitFor(() => expect(h.listSamples).toHaveBeenCalledTimes(2));
  });

  it('opens the exception dialog filled in from a match', async () => {
    const onExceptionAdded = vi.fn();
    h.createException.mockResolvedValue({ exception: {} });
    render(RuleTryPanel, { ...props, onExceptionAdded });
    await preview();
    await fireEvent.click(screen.getByRole('button', { name: 'Make exception' }));
    expect(await screen.findByLabelText('Field 2')).toHaveValue('entity.ip');
    expect(screen.getByLabelText('Value 2')).toHaveValue('203.0.113.9');
    await fireEvent.click(screen.getByRole('button', { name: 'Add exception' }));
    await waitFor(() => expect(onExceptionAdded).toHaveBeenCalled());
    expect(h.createException.mock.calls[0][2].conditions).toEqual([
      { field: 'service', operator: 'equals', values: ['web'] },
      { field: 'entity.ip', operator: 'equals', values: ['203.0.113.9'] },
      { field: 'entity.user', operator: 'equals', values: ['bob'] },
    ]);
  });

  it('a member gets the preview without the buttons the server refuses', async () => {
    render(RuleTryPanel, { ...props, canManage: false });
    await preview();
    expect(screen.queryByRole('button', { name: /Sample: must/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Make exception' })).toBeNull();
  });
});

describe('exception prefill', () => {
  it('narrows a match to its address and user', () => {
    expect(prefillFromMatch({ ...match, entities: [{ type: 'host', value: 'db1' }] }).conditions.map((c) => c.field))
      .toEqual(['service', 'entity.host']);
  });

  it('takes from a sample only the fields that say who or where', () => {
    const log = { message: 'x', service: 'web', metadata: { client_ip: '203.0.113.9', user: 'bob', status: '500', n: 1 } };
    expect(prefillFromSample(log).conditions.map((c) => [c.field, c.values[0]])).toEqual([
      ['service', 'web'],
      ['client_ip', '203.0.113.9'],
      ['user', 'bob'],
    ]);
  });
});
