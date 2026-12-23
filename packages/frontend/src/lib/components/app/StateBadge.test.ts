import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import StateBadge from './StateBadge.svelte';

describe('StateBadge', () => {
  it.each([
    ['open', 'Open', 'text-warning-text'],
    ['firing', 'Firing', 'text-destructive-text'],
    ['down', 'Down', 'text-destructive-text'],
    ['acknowledged', 'Acknowledged', 'text-info-text'],
    ['investigating', 'Acknowledged', 'text-info-text'],
    ['resolved', 'Resolved', 'text-success-text'],
    ['ok', 'OK', 'text-success-text'],
    ['ignored', 'Ignored', 'text-muted-foreground'],
    ['snoozed', 'Snoozed', 'text-muted-foreground'],
    ['disabled', 'Disabled', 'text-muted-foreground'],
  ])('%s has its colour, a shape and the word', (state, word, colour) => {
    render(StateBadge, { state });
    const badge = screen.getByTestId('state-badge');
    expect(badge).toHaveTextContent(word);
    expect(badge).toHaveClass(colour);
    expect(badge.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });

  it('takes another word for the same state', () => {
    render(StateBadge, { state: 'disabled', label: 'Off' });
    expect(screen.getByTestId('state-badge')).toHaveTextContent('Off');
  });
});
