import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  list: vi.fn(),
  set: vi.fn(),
  remove: vi.fn(),
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
vi.mock('$lib/api/ai-prices', () => ({ aiPricesAPI: { list: h.list, set: h.set, remove: h.remove } }));
vi.mock('$lib/stores/toast', () => ({ toastStore: h.toast }));

import Page from './+page.svelte';
import { organizationStore } from '$lib/stores/organization';

const org = (role: 'owner' | 'admin' | 'member') => ({
  id: 'org-1',
  name: 'Acme',
  slug: 'acme',
  ownerId: 'user-1',
  role,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
});

const tier = { minInput: 0, input: 2.5, output: 10, cacheRead: 1.25, cacheWrite: null };
const models = [
  { provider: 'openai', model: 'gpt-4o', calls: 1200, price: { source: 'bundled', validFrom: '2026-12-21', tiers: [tier, { ...tier, minInput: 200000, input: 5 }] }, custom: false },
  { provider: '', model: 'mine', calls: 3, price: null, custom: false },
  { provider: 'testco', model: 'own', calls: 0, price: { source: 'organization', validFrom: '2026-12-01', tiers: [tier] }, custom: true },
];

describe('AI prices page', () => {
  beforeEach(() => {
    localStorage.clear();
    h.list.mockReset().mockResolvedValue({ models, downloadEnabled: true, seenUnavailable: false });
    h.set.mockReset().mockResolvedValue(undefined);
    h.remove.mockReset().mockResolvedValue(undefined);
    organizationStore.setCurrentOrganization(org('owner') as never);
  });

  const row = (model: string) => screen.getByTestId(`price-${model}`);

  it('shows each model with its price and where it comes from', async () => {
    render(Page);
    await waitFor(() => expect(row('gpt-4o')).toBeInTheDocument());
    expect(h.list).toHaveBeenCalledWith('org-1');
    expect(row('gpt-4o').textContent).toContain('$2.5');
    expect(row('gpt-4o').textContent).toContain('Included');
    expect(row('gpt-4o').textContent).toContain('over 200,000');
    expect(row('mine').textContent).toContain('Not set');
    expect(row('mine').textContent).not.toContain('$0');
    expect(row('own').textContent).toContain('Yours');
  });

  it('still shows the prices of the organization when the models seen cannot be read', async () => {
    h.list.mockResolvedValue({ models: [models[2]], downloadEnabled: true, seenUnavailable: true });
    render(Page);
    await waitFor(() => expect(row('own')).toBeInTheDocument());
    expect(screen.getByRole('status').textContent).toContain('could not be read');
    expect(screen.getByRole('button', { name: 'Edit price of own' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /add model/i })).toBeInTheDocument();
  });

  it('shows every price and action on a phone, without a table', async () => {
    const real = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes('max-width'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    try {
      render(Page);
      await waitFor(() => expect(row('gpt-4o')).toBeInTheDocument());
      expect(screen.queryByRole('table')).not.toBeInTheDocument();
      expect(row('gpt-4o').textContent).toContain('$10');
      expect(screen.getByRole('button', { name: 'Set price for mine' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Remove your price of own' })).toBeInTheDocument();
    } finally {
      window.matchMedia = real;
    }
  });

  it('lets a member read only', async () => {
    organizationStore.setCurrentOrganization(org('member') as never);
    render(Page);
    await waitFor(() => expect(row('gpt-4o')).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: /set price/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /edit price/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /add model/i })).not.toBeInTheDocument();
  });

  it('sets a price from today, leaving empty cache prices unset', async () => {
    render(Page);
    await waitFor(() => expect(row('mine')).toBeInTheDocument());
    await fireEvent.click(screen.getByRole('button', { name: 'Set price for mine' }));
    await fireEvent.input(screen.getByLabelText('Input'), { target: { value: '1.5' } });
    await fireEvent.input(screen.getByLabelText('Output'), { target: { value: '6' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(h.set).toHaveBeenCalledTimes(1));
    expect(h.set).toHaveBeenCalledWith({
      organizationId: 'org-1',
      provider: '',
      model: 'mine',
      validFrom: new Date().toISOString().slice(0, 10),
      tiers: [{ minInput: 0, input: 1.5, output: 6, cacheRead: null, cacheWrite: null }],
    });
  });

  it('refuses to save without the input and output prices', async () => {
    render(Page);
    await waitFor(() => expect(row('mine')).toBeInTheDocument());
    await fireEvent.click(screen.getByRole('button', { name: 'Set price for mine' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(h.set).not.toHaveBeenCalled();
    const input = screen.getByLabelText('Input');
    await waitFor(() => expect(input).toHaveFocus());
    expect(input).toHaveAccessibleDescription('Enter a price such as 1.5');
    expect(screen.getByLabelText('Output')).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByLabelText('Cache read')).toHaveAttribute('aria-invalid', 'false');
  });

  it('takes a comma as the decimal sign, but not where it could group thousands', async () => {
    render(Page);
    await waitFor(() => expect(row('mine')).toBeInTheDocument());
    await fireEvent.click(screen.getByRole('button', { name: 'Set price for mine' }));
    const type = (label: string, value: string) => fireEvent.input(screen.getByLabelText(label), { target: { value } });
    await type('Input', '1,5');
    await type('Output', '1,500');
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(h.set).not.toHaveBeenCalled();
    await type('Output', '0,125');
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(h.set).toHaveBeenCalled());
    expect(h.set.mock.calls[0][0].tiers[0]).toMatchObject({ input: 1.5, output: 0.125 });
  });

  it('keeps the context tiers of the price it edits', async () => {
    render(Page);
    await waitFor(() => expect(row('gpt-4o')).toBeInTheDocument());
    await fireEvent.click(screen.getByRole('button', { name: 'Edit price of gpt-4o' }));
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(h.set).toHaveBeenCalledTimes(1));
    expect(h.set.mock.calls[0][0].tiers).toEqual(models[0].price!.tiers);
  });

  it('goes back to the public price', async () => {
    render(Page);
    await waitFor(() => expect(row('own')).toBeInTheDocument());
    await fireEvent.click(screen.getByRole('button', { name: 'Remove your price of own' }));
    await fireEvent.click(await screen.findByRole('button', { name: 'Remove price' }));
    await waitFor(() => expect(h.remove).toHaveBeenCalledWith('org-1', 'testco', 'own'));
  });
});
