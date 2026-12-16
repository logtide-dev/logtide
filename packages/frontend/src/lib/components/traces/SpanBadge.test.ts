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

describe('SpanBadge icons', () => {
  const icon = { title: 'PostgreSQL', path: 'M0 0h24v24H0z' };

  it('renders only the icon for a database badge', () => {
    const { container } = render(SpanBadge, {
      badge: { label: 'postgresql', tone: 'muted', title: 'Database postgresql', icon },
    });
    const img = screen.getByRole('img', { name: 'PostgreSQL' });
    expect(img.getAttribute('title')).toBe('PostgreSQL');
    expect(img.className).toContain('text-muted-foreground');
    expect(img.className).not.toContain('bg-');
    expect(container.querySelector('svg')?.getAttribute('fill')).toBe('currentColor');
    expect(container.querySelector('path')?.getAttribute('d')).toBe(icon.path);
    expect(container.textContent?.trim()).toBe('');
  });

  it('renders only the icon for a messaging badge', () => {
    render(SpanBadge, {
      badge: { label: 'rabbitmq', tone: 'muted', title: 'Messaging rabbitmq', icon: { title: 'RabbitMQ', path: 'M1 1h2' } },
    });
    expect(screen.getByRole('img', { name: 'RabbitMQ' })).toBeInTheDocument();
    expect(screen.queryByText('rabbitmq')).toBeNull();
  });

  it('falls back to the text pill without an icon', () => {
    render(SpanBadge, { badge: { label: 'homegrown', tone: 'muted', title: 'Database homegrown' } });
    expect(screen.getByText('homegrown').className).toContain('font-mono');
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('renders the icon and the operation label in the pill for Gen AI', () => {
    render(SpanBadge, {
      badge: {
        label: 'chat',
        tone: 'critical',
        title: 'GenAI operation chat',
        icon: { title: 'Anthropic', path: 'M2 2h2' },
      },
    });
    const pill = screen.getByText('chat');
    expect(pill.className).toContain('text-critical-text');
    expect(pill.querySelector('svg')).not.toBeNull();
    expect(screen.getByRole('img', { name: 'Anthropic' })).toBeInTheDocument();
  });

  it('keeps the text label next to a generic glyph for a database', () => {
    render(SpanBadge, {
      badge: { label: 'db2', tone: 'muted', title: 'Database db2', icon: { title: 'IBM Db2', path: '', glyph: 'database' } },
    });
    const pill = screen.getByText('db2');
    expect(pill.className).toContain('font-mono');
    expect(pill.querySelector('svg')).not.toBeNull();
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('keeps the text label next to a generic glyph for a queue', () => {
    render(SpanBadge, {
      badge: { label: 'activemq', tone: 'muted', title: 'Messaging activemq', icon: { title: 'Apache ActiveMQ', path: '', glyph: 'queue' } },
    });
    expect(screen.getByText('activemq').querySelector('svg')).not.toBeNull();
  });
});
