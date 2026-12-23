import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ webhookToChannel: vi.fn() }));
vi.mock('$lib/api/sigma-tuning', () => ({ sigmaTuningAPI: h }));
vi.mock('$lib/stores/toast', () => ({ toastStore: { success: vi.fn(), error: vi.fn() } }));

import WebhookAddressNotice from './WebhookAddressNotice.svelte';

const rule = { id: 'r1', organizationId: 'org-1', webhookUrl: 'https://hooks.example.com/services/secret', sameWebhookRules: 3 };

beforeEach(() => {
  h.webhookToChannel.mockReset().mockResolvedValue({ rule: { ...rule, webhookUrl: null }, channel: { id: 'c1', name: 'Webhook' }, rules: 4 });
});

describe('WebhookAddressNotice', () => {
  it('says the address has no effect, without showing its secret part', () => {
    const { container } = render(WebhookAddressNotice, { rule, canManage: true, onConverted: vi.fn() });
    expect(screen.getByText('hooks.example.com')).toBeInTheDocument();
    expect(container.textContent).toContain('LogTide never calls it');
    expect(container.innerHTML).not.toContain('secret');
  });

  it('makes a destination of it in one click, for the other rules too unless told otherwise', async () => {
    const onConverted = vi.fn();
    render(WebhookAddressNotice, { rule, canManage: true, onConverted });
    await fireEvent.click(screen.getByRole('button', { name: 'Make a destination of it' }));
    await waitFor(() => expect(onConverted).toHaveBeenCalled());
    expect(h.webhookToChannel).toHaveBeenLastCalledWith('r1', 'org-1', true);
    await fireEvent.click(screen.getByRole('checkbox'));
    await fireEvent.click(screen.getByRole('button', { name: 'Make a destination of it' }));
    await waitFor(() => expect(h.webhookToChannel).toHaveBeenLastCalledWith('r1', 'org-1', false));
  });

  it('gives members no button', () => {
    render(WebhookAddressNotice, { rule, canManage: false, onConverted: vi.fn() });
    expect(screen.queryByRole('button')).toBeNull();
  });
});
