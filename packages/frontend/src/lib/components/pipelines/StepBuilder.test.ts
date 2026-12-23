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

  it('shows every step of a pipeline saved with more than run, and says which do', () => {
    // Plain inputs, and few searches by role: both are slow over this many steps.
    const many = Array.from({ length: 52 }, () => ({ type: 'grok', pattern: 'a' })) as never;
    render(StepBuilder, { steps: many, onChange: vi.fn() });
    expect(screen.getByRole('alert')).toHaveTextContent('has 52 steps. Only the first 50 run. Remove 2 to save changes.');
    expect(screen.getAllByText(/^Step \d+ - Grok$/)).toHaveLength(52);
    expect(screen.getByText('Add step').closest('button')).toBeDisabled();
  });

  it('says nothing about a pipeline of ordinary length', () => {
    render(StepBuilder, { steps, onChange: vi.fn() });
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: /add step/i })).toBeEnabled();
  });
});
