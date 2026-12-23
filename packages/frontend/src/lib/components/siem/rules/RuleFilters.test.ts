import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/svelte';
import RuleFilters from './RuleFilters.svelte';
import { EMPTY_RULE_FILTERS } from './rule-filters';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('RuleFilters', () => {
  it('typing debounces onChange by 300ms', async () => {
    const onChange = vi.fn();
    render(RuleFilters, { value: EMPTY_RULE_FILTERS, onChange });
    const input = screen.getByRole('searchbox', { name: 'Search rules' });
    await fireEvent.input(input, { target: { value: 'ssh' } });
    await vi.advanceTimersByTimeAsync(299);
    expect(onChange).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith({ ...EMPTY_RULE_FILTERS, q: 'ssh' });
  });

  it('only the last keystroke within the window is emitted', async () => {
    const onChange = vi.fn();
    render(RuleFilters, { value: EMPTY_RULE_FILTERS, onChange });
    const input = screen.getByRole('searchbox', { name: 'Search rules' });
    await fireEvent.input(input, { target: { value: 's' } });
    await vi.advanceTimersByTimeAsync(200);
    await fireEvent.input(input, { target: { value: 'ssh' } });
    await vi.advanceTimersByTimeAsync(300);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange.mock.calls[0][0].q).toBe('ssh');
  });

  it('severity selection emits arrays', async () => {
    const onChange = vi.fn();
    render(RuleFilters, { value: { ...EMPTY_RULE_FILTERS, severity: ['high'] }, onChange });
    await fireEvent.click(screen.getByRole('button', { name: /^Severity:/ }));
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Critical' }));
    expect(onChange).toHaveBeenCalledWith({ ...EMPTY_RULE_FILTERS, severity: ['high', 'critical'] });
  });

  it('deselecting a severity removes it', async () => {
    const onChange = vi.fn();
    render(RuleFilters, { value: { ...EMPTY_RULE_FILTERS, severity: ['high'] }, onChange });
    await fireEvent.click(screen.getByRole('button', { name: 'Remove filter Severity: High' }));
    expect(onChange).toHaveBeenCalledWith({ ...EMPTY_RULE_FILTERS, severity: [] });
  });

  it('Clear resets everything', async () => {
    const onChange = vi.fn();
    render(RuleFilters, { value: { ...EMPTY_RULE_FILTERS, source: ['pack'] }, onChange });
    await fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(onChange).toHaveBeenCalledWith(EMPTY_RULE_FILTERS);
  });

  it('counts the rare filters on the button that holds them, and finds every one there', async () => {
    const onChange = vi.fn();
    const value = { ...EMPTY_RULE_FILTERS, severity: ['high'], source: ['pack'], quiet: true };
    render(RuleFilters, { value, onChange, projects: [{ id: 'p1', name: 'Web' }, { id: 'p2', name: 'App' }] });
    await fireEvent.click(screen.getByRole('button', { name: 'More filters, 2 active' }));
    expect(screen.getByRole('checkbox', { name: 'Packs' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'In a quiet period' })).toBeChecked();
    expect(screen.getByRole('combobox', { name: 'Tactic' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Project' })).toBeInTheDocument();
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Never fired' }));
    expect(onChange).toHaveBeenCalledWith({ ...value, neverFired: true });
  });

  it('shows no chips and no Clear when nothing is active', () => {
    render(RuleFilters, { value: EMPTY_RULE_FILTERS, onChange: vi.fn() });
    expect(screen.queryByRole('group', { name: 'Active filters' })).toBeNull();
  });

  it('has a chip for every active filter', () => {
    render(RuleFilters, {
      value: {
        q: 'ssh', severity: ['low'], tactic: ['impact', 'execution'], source: ['custom'], state: ['test'],
        readiness: ['no_logs'], project: 'p1', quiet: true, neverFired: true,
      },
      onChange: vi.fn(),
      projects: [{ id: 'p1', name: 'Web' }],
    });
    const names = screen.getAllByRole('button', { name: /^Remove filter/ }).map((b) => b.textContent?.trim());
    expect(names).toEqual([
      'Search: ssh', 'State: Test', 'Severity: Low', 'Can it match: No matching logs', 'Source: Custom',
      'Tactic: Impact', 'Tactic: Execution', 'Project: Web', 'In a quiet period', 'Never fired',
    ]);
  });
});
