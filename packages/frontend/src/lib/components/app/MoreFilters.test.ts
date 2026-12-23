import { describe, it, expect, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';
import Harness from './MoreFilters.harness.svelte';

const real = window.matchMedia;
afterEach(() => {
  window.matchMedia = real;
});

describe('MoreFilters', () => {
  it('keeps the main filters in the bar and counts only the rare ones', async () => {
    render(Harness, { mainCount: 2, count: 1 });
    expect(screen.getByRole('button', { name: 'Severity' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Source' })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'More filters, 1 active' }));
    expect(await screen.findByRole('button', { name: 'Source' })).toBeInTheDocument();
  });

  it('on a phone puts all of them in one sheet and counts them all', async () => {
    window.matchMedia = ((query: string) => ({
      matches: query.includes('max-width'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    render(Harness, { mainCount: 2, count: 1 });
    expect(screen.queryByRole('button', { name: 'Severity' })).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Filters, 3 active' }));
    const sheet = within(await screen.findByRole('dialog', { name: 'Filters' }));
    expect(sheet.getByRole('button', { name: 'Severity' })).toBeInTheDocument();
    expect(sheet.getByRole('button', { name: 'Source' })).toBeInTheDocument();
    await fireEvent.click(sheet.getByRole('button', { name: 'Show results' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});
