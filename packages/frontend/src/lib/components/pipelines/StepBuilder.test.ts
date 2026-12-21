import { describe, it, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import StepBuilder from './StepBuilder.svelte';

const steps = [
  { type: 'grok', pattern: 'a %{WORD:x}' },
  { type: 'grok', pattern: 'b %{WORD:y}' },
  { type: 'geoip', field: 'client_ip', target: 'geo' },
] as never;

describe('StepBuilder', () => {
  it('shows the steps read only, with nothing to add, move or remove', () => {
    render(StepBuilder, { steps, onChange: vi.fn(), readonly: true });
    for (const input of screen.getAllByRole('textbox')) expect(input).toBeDisabled();
    for (const toggle of screen.getAllByRole('switch')) expect(toggle).toBeDisabled();
    expect(screen.queryByRole('button', { name: /add step|remove step|move step/i })).toBeNull();
  });

  it('labels each field of two steps of the same type on its own', () => {
    render(StepBuilder, { steps, onChange: vi.fn() });
    const [first, second] = screen.getAllByLabelText('Grok pattern') as HTMLInputElement[];
    expect([first.value, second.value]).toEqual(['a %{WORD:x}', 'b %{WORD:y}']);
    expect(first.id).not.toBe(second.id);
  });
});
