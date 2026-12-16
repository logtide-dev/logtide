import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent, within, waitFor } from '@testing-library/svelte';
import { compareTraces } from '$lib/utils/trace-compare';
import CompareTree from './CompareTree.svelte';
import { sp, op, smallTrace } from './fixtures';

function setup(a = smallTrace('a'), b = smallTrace('b'), props: Record<string, unknown> = {}) {
  const cmp = compareTraces(a, b);
  const onOpen = vi.fn();
  const result = render(CompareTree, {
    rows: cmp.rows,
    scaleMs: Math.max(cmp.totals.durationA, cmp.totals.durationB, 1),
    serviceOrder: ['auth', 'pg', 'web'],
    onOpen,
    ...props,
  });
  return { cmp, onOpen, ...result };
}

const rowEls = (c: HTMLElement) => [...c.querySelectorAll<HTMLElement>('[data-compare-row]')];

describe('CompareTree', () => {
  it('shows one row per matched span with the operation name', () => {
    const { container } = setup();
    expect(rowEls(container).map((r) => r.querySelector('.truncate')?.textContent)).toEqual(['root', 'auth', 'db', 'query']);
  });

  it('marks one-sided rows as added or removed', () => {
    const b = [...smallTrace('b'), sp('bn', 'br', 90, 99, op('cache', 'redis'))];
    const a = [...smallTrace('a'), sp('ax', 'ar', 91, 95, op('legacy', 'old'))];
    const { container } = setup(a, b);
    const added = rowEls(container).find((r) => r.dataset.presence === 'b')!;
    const removed = rowEls(container).find((r) => r.dataset.presence === 'a')!;
    expect(within(added).getByText('Added')).toBeTruthy();
    expect(within(removed).getByText('Removed')).toBeTruthy();
    expect(added.querySelector('[data-side="a"]')).toBeNull();
    expect(added.querySelector('[data-side="b"]')).not.toBeNull();
  });

  it('shows a repeat group as counts and total durations', () => {
    const t = (p: string, n: number, each: number) => [
      sp(`${p}r`, null, 0, 1000, op('root')),
      ...Array.from({ length: n }, (_, i) => sp(`${p}${i}`, `${p}r`, i * 10, i * 10 + each, op('q'))),
    ];
    const { container } = setup(t('a', 6, 5), t('b', 7, 6));
    const group = rowEls(container)[1];
    expect(group.textContent).toContain('6 to 7 spans');
    expect(group.textContent).toContain('30ms');
    expect(group.textContent).toContain('42ms');
    expect(within(group).getByTestId('delta').textContent?.trim()).toBe('+12ms');
  });

  it('shows deltas with sign and never a small change as zero', () => {
    const b = smallTrace('b', 140);
    const { container } = setup(smallTrace('a'), b);
    const db = rowEls(container).find((r) => r.textContent?.includes('db'))!;
    expect(within(db).getByTestId('delta').textContent?.trim()).toBe('+50ms');
    const fast = [sp('r', null, 0, 1000.0, op('root')), sp('c', 'r', 0, 10, op('work'))];
    const slightly = [sp('r2', null, 0, 1000.0, op('root')), sp('c2', 'r2', 0, 11, op('work'))];
    const r2 = setup(fast, slightly);
    const work = rowEls(r2.container).find((r) => r.textContent?.includes('work'))!;
    expect(within(work).getByTestId('delta').textContent?.trim()).toBe('+1ms');
    expect(within(work).getByTestId('delta').textContent?.trim()).not.toBe('0ms');
  });

  it('colors bars by service and errors with the destructive token', () => {
    const b = smallTrace('b').map((s) => (s.span_id === 'ba' ? { ...s, status_code: 'ERROR' as const } : s));
    const { container } = setup(smallTrace('a'), b);
    const auth = rowEls(container)[1];
    expect((auth.querySelector('[data-side="a"]') as HTMLElement).style.background).toContain('--trace-1');
    expect((auth.querySelector('[data-side="b"]') as HTMLElement).style.background).toContain('--destructive');
  });

  it('calls onOpen with the side and span id of the clicked bar', async () => {
    const { container, onOpen } = setup();
    const db = rowEls(container)[2];
    await fireEvent.click(db.querySelector('[data-side="b"]')!);
    expect(onOpen).toHaveBeenCalledWith('b', 'bb');
    await fireEvent.click(db.querySelector('[data-side="a"]')!);
    expect(onOpen).toHaveBeenCalledWith('a', 'ab');
  });

  it('bars are native buttons with names, so Enter and Space are not intercepted', async () => {
    const { container } = setup();
    const bar = container.querySelector('[data-side="a"]') as HTMLButtonElement;
    expect(bar.tagName).toBe('BUTTON');
    expect(bar.getAttribute('aria-label')).toMatch(/^Open web: root in trace A/);
    const evt = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    bar.dispatchEvent(evt);
    expect(evt.defaultPrevented).toBe(false);
  });

  it('arrow keys move focus to the same bar of the next row', async () => {
    const { container } = setup();
    const first = container.querySelector('[data-row-index="0"] [data-side="b"]') as HTMLElement;
    first.focus();
    await fireEvent.keyDown(first, { key: 'ArrowDown' });
    await waitFor(() => expect(document.activeElement).toBe(container.querySelector('[data-row-index="1"] [data-side="b"]')));
    await fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' });
    await waitFor(() => expect(document.activeElement).toBe(first));
  });

  it('changed only hides unchanged rows but keeps changed rows ancestors', () => {
    const b = smallTrace('b').map((s) => (s.span_id === 'bc' ? { ...s, end_time: new Date(Date.parse(s.end_time) + 40).toISOString(), duration_ms: 60 } : s));
    const { container } = setup(smallTrace('a'), b, { changedOnly: true });
    expect(rowEls(container).map((r) => r.querySelector('.truncate')?.textContent)).toEqual(['root', 'db', 'query']);
  });

  it('errors only keeps rows with an error on either side', () => {
    const a = smallTrace('a').map((s) => (s.span_id === 'aa' ? { ...s, status_code: 'ERROR' as const } : s));
    const { container } = setup(a, smallTrace('b'), { errorsOnly: true });
    expect(rowEls(container).map((r) => r.querySelector('.truncate')?.textContent)).toEqual(['root', 'auth']);
  });

  it('says so when the filters leave nothing', () => {
    setup(smallTrace('a'), smallTrace('b'), { changedOnly: true });
    expect(screen.getByText('No rows match these filters.')).toBeTruthy();
  });

  it('stacks the two bars on a phone and keeps the numeric columns right aligned', () => {
    const { container } = setup();
    const lanes = container.querySelector('[data-testid="lanes"]')!;
    expect(lanes.className).toContain('max-md:flex-col');
    expect(container.querySelector('[data-testid="delta"]')!.className).toMatch(/text-right[\s\S]*tabular-nums|tabular-nums[\s\S]*text-right/);
    expect(container.querySelector('[data-testid="compare-scroll"]')!.className).toContain('overflow-x-hidden');
  });

  it('gives the operation the free width and truncates it', () => {
    const { container } = setup();
    const name = rowEls(container)[0].querySelector('.truncate')!;
    expect(name.className).toContain('flex-1');
    expect(name.className).toContain('min-w-0');
  });

  it('renders only a window of rows for two 10,000 span traces', () => {
    const t = (p: string) => {
      const spans = [sp(`${p}r`, null, 0, 100000, op('root'))];
      for (let i = 0; i < 100; i++) {
        spans.push(sp(`${p}c${i}`, `${p}r`, i * 1000, i * 1000 + 900, op(`child-${i}`)));
        for (let j = 0; j < 99; j++) spans.push(sp(`${p}c${i}g${j}`, `${p}c${i}`, i * 1000 + j, i * 1000 + j + 5, op(`leaf-${j}`)));
      }
      return spans;
    };
    const { container, cmp } = setup(t('a'), t('b'));
    expect(cmp.rows).toHaveLength(10_001);
    const n = rowEls(container).length;
    expect(n).toBeGreaterThan(0);
    expect(n).toBeLessThan(100);
    const scroller = container.querySelector('[data-testid="compare-scroll"]')!;
    expect(scroller.querySelectorAll('[aria-hidden="true"][style*="height"]').length).toBeGreaterThan(0);
  });
});

describe('CompareTree wording and phone layout', () => {
  const repeats = (p: string, n: number) => [
    sp(`${p}r`, null, 0, 1000, op('root')),
    ...Array.from({ length: n }, (_, i) => sp(`${p}${i}`, `${p}r`, i * 10, i * 10 + 5, op('q'))),
  ];

  it('says "12 spans" when both sides have the same count and "to" only when they differ', () => {
    const same = setup(repeats('a', 12), repeats('b', 12));
    expect(rowEls(same.container)[1].textContent).toContain('12 spans');
    expect(rowEls(same.container)[1].textContent).not.toContain('12 to 12');
    same.unmount();
    const differ = setup(repeats('a', 6), repeats('b', 7));
    expect(rowEls(differ.container)[1].textContent).toContain('6 to 7 spans');
  });

  it('on a phone keeps the A and B durations and gives each row two lines', () => {
    const real = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes('max-width'),
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    })) as unknown as typeof window.matchMedia;
    try {
      const { container } = setup();
      const row = rowEls(container)[0];
      expect(row.style.height).toBe('62px');
      expect(within(row).getByTestId('duration-a').textContent).toContain('A');
      expect(within(row).getByTestId('duration-b').className).not.toContain('max-md:hidden');
      expect(row.className).toContain('max-md:flex-wrap');
      expect(row.querySelector('[data-testid="lanes"]')!.className).toContain('max-md:w-full');
    } finally {
      window.matchMedia = real;
    }
  });
});
