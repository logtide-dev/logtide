import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import DomainExpiryCard from './DomainExpiryCard.svelte';

const read = { source: 'rdap' as const, readAt: '2026-12-21T10:00:00Z', expiresAt: '2027-01-10T23:59:59Z', daysRemaining: 20 };

describe('DomainExpiryCard', () => {
  it('shows the days left, the date and no percentage', () => {
    render(DomainExpiryCard, { props: { detail: { ...read, lookup: 'ok' } } });
    const card = screen.getByTestId('domain-detail');
    expect(card.textContent).toContain('20 days left');
    expect(card.textContent).toContain('2027-01-10');
    expect(card.textContent).not.toContain('%');
  });

  it('keeps the last date when the registry does not answer', () => {
    render(DomainExpiryCard, { props: { detail: { ...read, lookup: 'unavailable' } } });
    expect(screen.getByRole('status').textContent).toContain('the last date read');
    expect(screen.getByTestId('domain-detail').textContent).toContain('2027-01-10');
  });

  it('asks for a date when there is none', () => {
    render(DomainExpiryCard, {
      props: { detail: { lookup: 'not_published', expiresAt: undefined, source: null } },
    });
    expect(screen.getByRole('status').textContent).toContain('Edit the monitor to enter the date');
  });
});
