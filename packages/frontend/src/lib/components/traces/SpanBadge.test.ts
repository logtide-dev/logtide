import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import SpanBadge from './SpanBadge.svelte';

describe('SpanBadge', () => {
  it('renders the label with its title', () => {
    render(SpanBadge, { badge: { label: 'GET', tone: 'info', title: 'HTTP method' } });
    const el = screen.getByText('GET');
    expect(el.getAttribute('title')).toBe('HTTP method');
    expect(el.className).toContain('font-mono');
  });

  it.each([
    ['info', 'text-info-text'],
    ['success', 'text-success-text'],
    ['warning', 'text-warning-text'],
    ['critical', 'text-critical-text'],
    ['destructive', 'text-destructive-text'],
    ['muted', 'text-muted-foreground'],
  ] as const)('uses token classes for %s', (tone, cls) => {
    render(SpanBadge, { badge: { label: tone, tone, title: tone } });
    expect(screen.getByText(tone).className).toContain(cls);
  });
});
