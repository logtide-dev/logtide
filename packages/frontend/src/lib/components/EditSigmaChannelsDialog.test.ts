import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ getSigmaRuleChannels: vi.fn() }));
vi.mock('$lib/api/notification-channels', () => ({ notificationChannelsAPI: h }));
vi.mock('$lib/api/sigma', () => ({ sigmaAPI: {} }));
vi.mock('$lib/components/notification-channels', async () => ({
  ChannelSelector: (await import('../../test-stubs/ChannelSelectorStub.svelte')).default,
}));
vi.mock('$lib/components/notification-channels/WillNotify.svelte', async () => ({
  default: (await import('../../test-stubs/WillNotifyStub.svelte')).default,
}));
vi.mock('$lib/stores/organization', async () => {
  const { writable } = await import('svelte/store');
  return { currentOrganization: writable({ id: 'org-1' }) };
});

import Dialog from './EditSigmaChannelsDialog.svelte';

const rule = () => ({ id: 'r1', title: 'Brute force', level: 'high' }) as never;

beforeEach(() => h.getSigmaRuleChannels.mockReset().mockResolvedValue([]));

describe('edit destinations dialog', () => {
  it('does not reload the selection when the same rule is loaded again', async () => {
    const view = render(Dialog, { props: { open: true, rule: rule() } });
    await waitFor(() => expect(h.getSigmaRuleChannels).toHaveBeenCalledTimes(1));
    await view.rerender({ rule: rule() });
    expect(h.getSigmaRuleChannels).toHaveBeenCalledTimes(1);
  });
});
