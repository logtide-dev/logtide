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

  const openAdd = async () => {
    render(Page);
    await waitFor(() => expect(row('gpt-4o')).toBeInTheDocument());
    await fireEvent.click(screen.getByRole('button', { name: /add model/i }));
  };
  const type = (label: string, value: string) => fireEvent.input(screen.getByLabelText(label), { target: { value } });
  const offered = (label: string) =>
    [...((screen.getByLabelText(label) as HTMLInputElement).list?.options ?? [])].map((o) => o.value);

  it('offers the providers and models seen, and takes free text', async () => {
    await openAdd();
    expect(offered('Provider')).toEqual(['openai', 'testco']);
    expect(offered('Model')).toEqual(['gpt-4o', 'mine', 'own']);
    await type('Model', 'gpt-4o');
    expect(screen.getByLabelText('Provider')).toHaveValue('openai');
    await type('Provider', 'testco');
    expect(offered('Model')).toEqual(['own']);
    await type('Model', 'something-new');
    await type('Input', '1');
    await type('Output', '2');
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(h.set).toHaveBeenCalled());
    expect(h.set.mock.calls[0][0]).toMatchObject({ provider: 'testco', model: 'something-new' });
  });

  it('explains the fields, with the unit once, in the section title', async () => {
    await openAdd();
    const dialog = screen.getByRole('dialog').textContent!;
    expect(dialog).toContain('Type names as your traces send them.');
    expect(screen.getByRole('button', { name: 'About model names' })).toBeInTheDocument();
    expect(dialog).toContain('Calls from this day');
    expect(dialog.match(/1M tokens/g)).toHaveLength(1);
    expect(screen.getByLabelText('Cache read')).toHaveAccessibleDescription(/empty: costs as input/i);
    expect(screen.getByRole('group', { name: 'Model' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Prices, US dollars per 1M tokens' })).toBeInTheDocument();
    expect(screen.getByRole('group', { name: /long context/i })).toBeInTheDocument();
    const help = screen.getByText('What is a context tier?').closest('details')!;
    expect(help.open).toBe(false);
    expect(help.textContent).toContain('200,000');
  });

  it('shows what a call would cost as the prices are typed', async () => {
    await openAdd();
    const example = () => screen.getByTestId('price-example').textContent;
    expect(example()).not.toContain('$0');
    await type('Input', '3');
    await type('Output', '15');
    expect(example()).toContain('A call with 10,000 input and 1,000 output tokens costs $0.05');
    await fireEvent.click(screen.getByRole('button', { name: 'Add context tier' }));
    await type('Above this many input tokens', '5000');
    expect(example()).not.toContain('costs');
  });

  it.each([
    ['gpt-4o', /included with LogTide/],
    ['own', /yours, from 2026-12-01.*replaces/],
  ])('says where the price of %s comes from and what saving replaces', async (model, text) => {
    render(Page);
    await waitFor(() => expect(row(model)).toBeInTheDocument());
    await fireEvent.click(screen.getByRole('button', { name: `Edit price of ${model}` }));
    expect(screen.getByRole('heading', { name: `Price of ${model}` })).toBeInTheDocument();
    expect(screen.getByTestId('price-current').textContent).toMatch(text);
  });

  it('marks a context size given twice next to its field', async () => {
    await openAdd();
    await type('Model', 'mine');
    await type('Input', '1');
    await type('Output', '2');
    for (const i of [1, 2]) {
      await fireEvent.click(screen.getByRole('button', { name: 'Add context tier' }));
      await fireEvent.input(screen.getAllByLabelText('Input')[i], { target: { value: '1' } });
      await fireEvent.input(screen.getAllByLabelText('Output')[i], { target: { value: '2' } });
      await fireEvent.input(screen.getAllByLabelText('Above this many input tokens')[i - 1], { target: { value: '1000' } });
    }
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(h.set).not.toHaveBeenCalled();
    expect(screen.getAllByLabelText('Above this many input tokens')[1]).toHaveAccessibleDescription(
      'Another tier already starts at this size',
    );
  });
});
