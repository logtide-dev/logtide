import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import SnoozeDialog from './SnoozeDialog.svelte';
import type { AlertRule } from '$lib/api/alerts';

const rule = { id: 'r1', name: 'High errors', enabled: true, snoozedUntil: null } as AlertRule;

function mount() {
  const onSnooze = vi.fn();
  render(SnoozeDialog, { props: { open: true, rule, onSnooze } });
  return onSnooze;
}

describe('SnoozeDialog', () => {
  it.each([
    ['1 hour', 1],
    ['4 hours', 4],
    ['24 hours', 24],
  ])('snoozes for %s from now', async (label, hours) => {
    const onSnooze = mount();
    const before = Date.now();
    await fireEvent.click(await screen.findByRole('button', { name: `Snooze for ${label}` }));
    const [target, iso] = onSnooze.mock.calls[0];
    expect(target).toBe(rule);
    const delta = new Date(iso).getTime() - before - hours * 3_600_000;
    expect(delta).toBeGreaterThanOrEqual(0);
    expect(delta).toBeLessThan(5_000);
  });

  it('takes a time of its own, only in the future', async () => {
    const onSnooze = mount();
    const field = await screen.findByLabelText('Or until');
    const submit = screen.getByRole('button', { name: 'Snooze' });
    await fireEvent.input(field, { target: { value: '2020-01-01T10:00' } });
    await fireEvent.click(submit);
    expect(screen.getByRole('alert')).toHaveTextContent('Choose a time in the future');
    expect(onSnooze).not.toHaveBeenCalled();
    await fireEvent.input(field, { target: { value: '2099-01-01T10:00' } });
    await fireEvent.click(submit);
    expect(onSnooze.mock.calls[0][1]).toBe(new Date('2099-01-01T10:00').toISOString());
  });
});
