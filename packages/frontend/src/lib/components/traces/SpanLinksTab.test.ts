import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import SpanLinksTab from './SpanLinksTab.svelte';

function props(over: Record<string, unknown> = {}) {
  return {
    links: [],
    currentTraceId: 't1',
    projectId: 'p1',
    onSelectSpan: vi.fn(),
    ...over,
  } as any;
}

describe('SpanLinksTab', () => {
  it('says so when there are no links', () => {
    render(SpanLinksTab, props());
    expect(screen.getByText('No links recorded')).toBeInTheDocument();
  });

  it('shows trace id, span id and attributes of a link', () => {
    render(
      SpanLinksTab,
      props({ links: [{ trace_id: 't2', span_id: 'sp2', attributes: { 'link.kind': 'retry_of' } }] })
    );
    expect(screen.getByText('t2')).toBeInTheDocument();
    expect(screen.getByText('sp2')).toBeInTheDocument();
    expect(screen.getByText('link.kind')).toBeInTheDocument();
    expect(screen.getByText('retry_of')).toBeInTheDocument();
  });

  it('a link to the same trace selects the span instead of navigating', async () => {
    const onSelectSpan = vi.fn();
    render(SpanLinksTab, props({ links: [{ trace_id: 't1', span_id: 'sp9' }], onSelectSpan }));
    expect(screen.queryByRole('link')).toBeNull();
    await fireEvent.click(screen.getByRole('button', { name: 'Go to span sp9' }));
    expect(onSelectSpan).toHaveBeenCalledWith('sp9');
  });

  it('a link to another trace opens that trace at the linked span', () => {
    render(SpanLinksTab, props({ links: [{ trace_id: 't2', span_id: 'sp2' }] }));
    const href = screen.getByRole('link', { name: 'Open trace t2' }).getAttribute('href') ?? '';
    const url = new URL(href, 'http://x');
    expect(url.pathname).toBe('/dashboard/traces/t2');
    expect(url.searchParams.get('project')).toBe('p1');
    expect(url.searchParams.get('span')).toBe('sp2');
  });

  it('reads camelCase link fields too', () => {
    render(SpanLinksTab, props({ links: [{ traceId: 't3', spanId: 'sp3' }] }));
    expect(screen.getByRole('link', { name: 'Open trace t3' }).getAttribute('href')).toContain('span=sp3');
  });

  it('a same trace link to a span that is not loaded is not clickable', () => {
    render(
      SpanLinksTab,
      props({ links: [{ trace_id: 't1', span_id: 'gone' }], isKnown: () => false })
    );
    expect(screen.queryByRole('button', { name: 'Go to span gone' })).toBeNull();
    expect(screen.getByText('Span not loaded')).toBeInTheDocument();
  });

  it('skips entries without a trace or span id', () => {
    render(SpanLinksTab, props({ links: [{ attributes: { a: 1 } }, null] }));
    expect(screen.getByText('No links recorded')).toBeInTheDocument();
  });
});
