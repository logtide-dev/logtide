import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/svelte';
import type { SigmaRuleVersion } from '@logtide/shared';

const h = vi.hoisted(() => ({
  listVersions: vi.fn(),
  getVersion: vi.fn(),
  restoreVersion: vi.fn(),
  warning: vi.fn(),
}));

vi.mock('$lib/api/sigma-testing', () => ({ sigmaTestingAPI: h }));
vi.mock('$lib/stores/toast', () => ({
  toastStore: { success: vi.fn(), error: vi.fn(), warning: h.warning },
}));

import RuleVersionsPanel from './RuleVersionsPanel.svelte';

const version = (n: number, over: Partial<SigmaRuleVersion> = {}): SigmaRuleVersion => ({
  version: n,
  origin: 'edited',
  sourceCommit: null,
  restoredFrom: null,
  author: { id: 'u1', name: 'Ada' },
  createdAt: '2026-12-22T09:00:00.000Z',
  current: false,
  ...over,
});

const props = {
  organizationId: 'o1', ruleId: 'r1', canManage: true, editable: true, source: 'custom' as const, onRestored: vi.fn(),
};

beforeEach(() => {
  Object.values(h).forEach((m) => m.mockReset());
  h.listVersions.mockResolvedValue({
    versions: [version(2, { current: true }), version(1, { origin: 'before', author: null })],
  });
});
afterEach(cleanup);

describe('RuleVersionsPanel', () => {
  it('lists who and when, and shows what changed', async () => {
    h.getVersion.mockResolvedValue({
      version: {
        ...version(2),
        yaml: "title: Finds two\nlevel: high\n",
        previousYaml: "title: Finds two\nlevel: low\n",
      },
    });
    render(RuleVersionsPanel, props);
    expect(await screen.findByText('Ada')).toBeInTheDocument();
    expect(screen.getByText('Not recorded')).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('button', { name: 'Show changes of version 2' }));
    expect(h.getVersion).toHaveBeenCalledWith('r1', 2, 'o1');
    expect(await screen.findByText(/severity from low to high/)).toBeInTheDocument();
  });

  it('restores after a confirmation and says what the samples think', async () => {
    const onRestored = vi.fn();
    h.restoreVersion.mockResolvedValue({ rule: { id: 'r1' }, samples: { total: 3, failing: 1 } });
    render(RuleVersionsPanel, { ...props, onRestored });
    await fireEvent.click(await screen.findByRole('button', { name: 'Restore version 1' }));
    expect(h.restoreVersion).not.toHaveBeenCalled();
    await fireEvent.click(await screen.findByRole('button', { name: 'Restore version' }));
    await waitFor(() => expect(onRestored).toHaveBeenCalledWith({ id: 'r1' }));
    expect(h.restoreVersion).toHaveBeenCalledWith('r1', 1, 'o1');
    expect(h.warning).toHaveBeenCalledWith('Version 1 restored. 1 of 3 sample logs no longer behaves as expected.');
  });

  it('says when the restored text cannot run and the rule was turned off', async () => {
    h.restoreVersion.mockResolvedValue({
      rule: {
        id: 'r1', state: 'off', supported: false,
        supportProblems: [{ code: 'x', message: 'count() is not supported', path: 'condition' }],
      },
      samples: { total: 0, failing: 0 },
    });
    render(RuleVersionsPanel, props);
    await fireEvent.click(await screen.findByRole('button', { name: 'Restore version 1' }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Restore version' }));
    await waitFor(() =>
      expect(h.warning).toHaveBeenCalledWith(
        'Version 1 restored, but LogTide cannot run this text, so the rule is off. count() is not supported',
      ),
    );
  });

  it.each([
    ['sigmahq', /comes from SigmaHQ/],
    ['repository', /comes from a repository/],
    ['pack', /comes from a detection pack/],
  ] as const)('says why a rule from %s cannot be restored', async (source, reason) => {
    render(RuleVersionsPanel, { ...props, editable: false, source });
    await screen.findByText('Version 1');
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Restore/ })).toBeNull();
  });

  it('gives a member no restore button', async () => {
    render(RuleVersionsPanel, { ...props, canManage: false });
    await screen.findByText('Version 1');
    expect(screen.queryByRole('button', { name: /Restore/ })).toBeNull();
  });

  it('an error is not an empty list', async () => {
    h.listVersions.mockRejectedValue(new Error('boom'));
    render(RuleVersionsPanel, props);
    expect(await screen.findByText('Could not load versions')).toBeInTheDocument();
    expect(screen.queryByText(/No changes recorded/)).toBeNull();
  });
});
