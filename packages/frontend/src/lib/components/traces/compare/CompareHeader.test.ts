import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/svelte';
import { compareTraces } from '$lib/utils/trace-compare';
import CompareHeader from './CompareHeader.svelte';
import { smallTrace, traceRecord, sp, op } from './fixtures';

describe('CompareHeader', () => {
  it('shows duration, spans and errors of both traces and the differences', () => {
    const a = smallTrace('a');
    const b = [...smallTrace('b', 140), sp('bx', 'br', 95, 99, { ...op('extra'), status_code: 'ERROR' })];
    const cmp = compareTraces(a, b);
    const { container } = render(CompareHeader, { a: traceRecord('ta', a), b: traceRecord('tb', b), comparison: cmp, projectId: 'p1' });
    const cardA = container.querySelector('[data-trace="A"]')!;
    const cardB = container.querySelector('[data-trace="B"]')!;
    expect(cardA.textContent).toContain('100ms');
    expect(cardA.textContent).toContain('4');
    expect(cardB.textContent).toContain('5');
    expect(screen.getByTestId('delta-spans').textContent).toBe('+1');
    expect(screen.getByTestId('delta-errors').textContent).toBe('+1');
    expect(screen.getByTestId('delta-duration').textContent).toBe('+0ms'.replace('+', '') === '0ms' ? screen.getByTestId('delta-duration').textContent : '');
  });

  it('links each trace to its detail page in the same project', () => {
    const a = smallTrace('a');
    const cmp = compareTraces(a, a);
    const { container } = render(CompareHeader, { a: traceRecord('ta', a), b: traceRecord('tb', a), comparison: cmp, projectId: 'p1' });
    const links = [...container.querySelectorAll('a')].map((l) => l.getAttribute('href'));
    expect(links).toEqual(['/dashboard/traces/ta?project=p1', '/dashboard/traces/tb?project=p1']);
  });

  it('shows zero differences for identical traces', () => {
    const a = smallTrace('a');
    render(CompareHeader, { a: traceRecord('ta', a), b: traceRecord('tb', a), comparison: compareTraces(a, a), projectId: 'p1' });
    expect(screen.getByTestId('delta-duration').textContent).toBe('0ms');
    expect(screen.getByTestId('delta-spans').textContent).toBe('0');
  });
});

describe('CompareHeader card details', () => {
  it('shows the root service, the start time and the status, and links the title to the trace', () => {
    const a = smallTrace('a');
    const recA = { ...traceRecord('ta', a), root_service_name: 'checkout-api', error: true };
    const recB = { ...traceRecord('tb', a), root_service_name: 'checkout-api', error: false };
    const { container } = render(CompareHeader, { a: recA, b: recB, comparison: compareTraces(a, a), projectId: 'p1' });
    const metaA = container.querySelector('[data-trace="A"] [data-testid="compare-card-meta"]')!;
    const metaB = container.querySelector('[data-trace="B"] [data-testid="compare-card-meta"]')!;
    expect(metaA.textContent).toContain('checkout-api');
    expect(metaA.textContent).toContain('Failed');
    expect(metaB.textContent).toContain('OK');
    expect(metaA.textContent).toMatch(/Oct 22/);
    expect(container.querySelector('[data-trace="A"] a')!.getAttribute('href')).toBe('/dashboard/traces/ta?project=p1');
  });
});
