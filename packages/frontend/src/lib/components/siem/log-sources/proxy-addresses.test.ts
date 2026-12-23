import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({ get: vi.fn(), save: vi.fn() }));
vi.mock('$lib/api/sigma-tuning', () => ({ proxyAPI: h }));
vi.mock('$lib/stores/toast', () => ({ toastStore: { success: vi.fn(), error: vi.fn() } }));

import ProxyAddresses from './ProxyAddresses.svelte';

const suggestion = { entry: '172.64.0.0/13', provider: 'Cloudflare', clients: 40, detections: 90, lastSeen: '2026-12-22T10:00:00.000Z' };

beforeEach(() => {
  h.get.mockReset().mockResolvedValue({ proxyIps: ['10.0.0.1'], suggestedProxies: [suggestion] });
  h.save.mockReset().mockImplementation(async (_org: string, proxyIps: string[]) => ({ proxyIps }));
});

describe('proxy addresses', () => {
  it('adds a suggestion only on a click, next to a warning', async () => {
    render(ProxyAddresses, { organizationId: 'org-1', canManage: true });
    expect(await screen.findByText(/40 clients in 90 detections/)).toBeInTheDocument();
    expect(screen.getByText(/only if it is yours/)).toBeInTheDocument();
    expect(h.save).not.toHaveBeenCalled();
    await fireEvent.click(screen.getByRole('button', { name: 'Add 172.64.0.0/13' }));
    await waitFor(() => expect(h.save).toHaveBeenCalledWith('org-1', ['10.0.0.1', '172.64.0.0/13']));
    await waitFor(() => expect(screen.queryByText(/Possible proxies/)).not.toBeInTheDocument());
    await fireEvent.click(screen.getByRole('button', { name: 'Remove 10.0.0.1' }));
    await waitFor(() => expect(h.save).toHaveBeenLastCalledWith('org-1', ['172.64.0.0/13']));
  });

  it('shows why an address was refused, and is read only for members', async () => {
    h.save.mockRejectedValue(new Error('Not an IP address or range'));
    const { unmount } = render(ProxyAddresses, { organizationId: 'org-1', canManage: true });
    await fireEvent.input(await screen.findByLabelText('Address or range'), { target: { value: 'proxy.local' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Add proxy' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Not an IP address');
    unmount();
    h.get.mockResolvedValue({ proxyIps: ['10.0.0.1'] });
    render(ProxyAddresses, { organizationId: 'org-1', canManage: false });
    expect(await screen.findByText('10.0.0.1')).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});
