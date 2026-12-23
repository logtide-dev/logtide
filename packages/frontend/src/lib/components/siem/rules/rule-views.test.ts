import { describe, it, expect, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import { vi } from 'vitest';
import RuleViews from './RuleViews.svelte';
import { EMPTY_RULE_FILTERS } from './rule-filters';
import { READY_VIEWS, hiddenColumns, sameFilters, savedViews, storeViews } from './rule-views';

beforeEach(() => localStorage.clear());

describe('rule views', () => {
  it('compares choices whatever their order', () => {
    const a = { ...EMPTY_RULE_FILTERS, readiness: ['no_logs', 'missing_fields'] };
    const b = { ...EMPTY_RULE_FILTERS, readiness: ['missing_fields', 'no_logs'] };
    expect(sameFilters(a, b)).toBe(true);
    expect(sameFilters(a, EMPTY_RULE_FILTERS)).toBe(false);
  });

  it('keeps views apart for each organization and survives broken storage', () => {
    storeViews('org-1', [{ name: 'Mine', filters: { ...EMPTY_RULE_FILTERS, q: 'ssh' } }]);
    expect(savedViews('org-1').map((v) => v.name)).toEqual(['Mine']);
    expect(savedViews('org-2')).toEqual([]);
    localStorage.setItem('logtide:rule-views:org-1', '{broken');
    expect(savedViews('org-1')).toEqual([]);
    expect(hiddenColumns()).toEqual(['tags']);
  });

  it('applies a ready view and saves the current one under a name', async () => {
    const onChoose = vi.fn();
    render(RuleViews, {
      organizationId: 'org-1',
      filters: { ...EMPTY_RULE_FILTERS, q: 'ssh' },
      onChoose,
      hidden: [],
      onColumns: vi.fn(),
    });
    const open = () => fireEvent.click(screen.getByRole('button', { name: /^View:/ }));
    await open();
    await fireEvent.click(await screen.findByRole('button', { name: /^Needs attention/ }));
    expect(onChoose).toHaveBeenCalledWith(READY_VIEWS[1].filters);

    await open();
    await fireEvent.input(await screen.findByLabelText('Name of the view'), { target: { value: 'SSH' } });
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(savedViews('org-1')[0]).toMatchObject({ name: 'SSH', filters: { q: 'ssh' } });
    expect(screen.getByRole('button', { name: 'View: SSH' })).toBeInTheDocument();
    await open();
    expect(await screen.findByRole('button', { name: 'SSH', pressed: true })).toBeInTheDocument();
  });
});
