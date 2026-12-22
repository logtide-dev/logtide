import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/svelte';

const h = vi.hoisted(() => ({
  goto: vi.fn(),
  listPatterns: vi.fn(),
  updatePattern: vi.fn(),
  testPattern: vi.fn(),
}));

vi.mock('$app/navigation', () => ({ goto: h.goto }));
vi.mock('$lib/api/patterns', () => ({
  patternsAPI: {
    listPatterns: h.listPatterns,
    createPattern: vi.fn(),
    updatePattern: h.updatePattern,
    deletePattern: vi.fn(),
    testPattern: h.testPattern,
  },
}));

import Page from './+page.svelte';
import { authStore } from '$lib/stores/auth';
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

describe('identifiers page', () => {
  beforeEach(() => {
    localStorage.clear();
    h.listPatterns.mockReset();
    h.updatePattern.mockReset();
    h.updatePattern.mockResolvedValue({});
    h.listPatterns.mockResolvedValue({
      custom: [
        {
          id: 'p1',
          name: 'customer_id',
          displayName: 'Customer ID',
          pattern: 'CUS-[A-Z0-9]{8}',
          fieldNames: ['customer_id'],
          priority: 50,
          enabled: true,
        },
      ],
      defaults: [],
    });
    authStore.setAuth({ id: 'user-1', email: 'a@b.c', name: 'Test User' }, 'token-1');
    organizationStore.clear();
    organizationStore.setCurrentOrganization(org('owner') as never);
  });

  it('shows the Identifiers header', async () => {
    const { container } = render(Page);
    await screen.findByText('Customer ID');
    expect(screen.getByRole('heading', { level: 1, name: 'Identifiers' })).toBeInTheDocument();
    expect(screen.getByText('Applies to: Organization')).toBeInTheDocument();
    expect(container.textContent).not.toMatch(/Identifier Patterns/);
  });

  it('owner can add, edit and delete', async () => {
    render(Page);
    await screen.findByText('Customer ID');
    expect(screen.getByRole('button', { name: /Add pattern/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Customer ID' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete Customer ID' })).toBeInTheDocument();
  });

  it('member sees notice and no write controls', async () => {
    organizationStore.setCurrentOrganization(org('member') as never);
    render(Page);
    await screen.findByText('Customer ID');
    expect(screen.getByTestId('read-only-notice').textContent).toContain('identifier extraction patterns');
    expect(screen.queryByRole('button', { name: /Add pattern/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Edit Customer ID' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete Customer ID' })).toBeNull();
    // testing a regex stays available
    expect(screen.getByRole('button', { name: /Test pattern/ })).toBeInTheDocument();
  });

  it('sends the current organization with every call and follows an organization switch', async () => {
    render(Page);
    await screen.findByText('Customer ID');
    expect(h.listPatterns).toHaveBeenLastCalledWith('org-1');

    // toggling a pattern updates it in the organization on screen
    await fireEvent.click(screen.getByRole('switch'));
    await waitFor(() => expect(h.updatePattern).toHaveBeenCalledTimes(1));
    expect(h.updatePattern.mock.calls[0][0]).toBe('org-1');
    expect(h.updatePattern.mock.calls[0][1]).toBe('p1');

    organizationStore.setCurrentOrganization({ ...org('owner'), id: 'org-2' } as never);
    await waitFor(() => expect(h.listPatterns).toHaveBeenLastCalledWith('org-2'));
  });

  it('says No matches only after the test ran', async () => {
    h.testPattern.mockResolvedValue({ matches: [], count: 0 });
    render(Page);
    await screen.findByText('Customer ID');
    await fireEvent.click(screen.getByRole('button', { name: 'Test Customer ID' }));
    const text = await screen.findByLabelText('Sample text');
    await fireEvent.input(text, { target: { value: 'nothing here' } });
    expect(screen.queryByText('No matches found')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Run test' }));
    expect(await screen.findByText('No matches found')).toBeInTheDocument();
    expect(h.testPattern.mock.calls[0]).toEqual([expect.stringMatching(/^org-/), expect.any(String), 'nothing here']);
    await fireEvent.input(text, { target: { value: 'other' } });
    await waitFor(() => expect(screen.queryByText('No matches found')).toBeNull());
  });
});

describe('identifiers test dialog, late answers', () => {
  it('drops the answer for an input that changed meanwhile', async () => {
    let answer!: (r: { matches: string[]; count: number }) => void;
    h.testPattern.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    h.listPatterns.mockResolvedValue({
      custom: [
        { id: 'p1', name: 'c', displayName: 'Customer ID', pattern: 'CUS', fieldNames: [], priority: 50, enabled: true },
      ],
      defaults: [],
    });
    render(Page);
    await screen.findByText('Customer ID');
    await fireEvent.click(screen.getByRole('button', { name: 'Test Customer ID' }));
    const text = await screen.findByLabelText('Sample text');
    await fireEvent.input(text, { target: { value: 'CUS one' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Run test' }));
    await fireEvent.input(text, { target: { value: 'something else' } });
    answer({ matches: ['CUS'], count: 1 });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run test' })).toBeEnabled());
    expect(screen.queryByText('Matches (1)')).toBeNull();
  });
});

describe('identifiers page when the patterns cannot be loaded', () => {
  it('shows the error and not "no custom patterns"', async () => {
    h.listPatterns.mockRejectedValue(new Error('Internal Server Error'));
    authStore.setAuth({ id: 'user-1', email: 'a@b.c', name: 'Test User' }, 'token-1');
    organizationStore.clear();
    organizationStore.setCurrentOrganization(org('owner') as never);
    render(Page);
    expect(await screen.findByText('Could not load identifier patterns')).toBeInTheDocument();
    expect(screen.queryByText(/No custom patterns yet/)).toBeNull();
    h.listPatterns.mockResolvedValue({ custom: [], defaults: [] });
    await fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText(/No custom patterns yet/)).toBeInTheDocument();
  });
});
