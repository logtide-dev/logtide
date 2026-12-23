import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/svelte';
import Notice from './Notice.svelte';
import Harness from './Notice.harness.svelte';

describe('Notice', () => {
  it('interrupts only for what is urgent', () => {
    const { unmount } = render(Notice, { tone: 'danger', text: 'It failed' });
    expect(screen.getByRole('alert')).toHaveTextContent('It failed');
    unmount();
    for (const tone of ['info', 'warning', 'success'] as const) {
      const r = render(Notice, { tone, text: tone });
      expect(screen.getByRole('status')).toHaveTextContent(tone);
      expect(screen.queryByRole('alert')).toBeNull();
      r.unmount();
    }
  });

  it('lets the caller set the role and other attributes', () => {
    render(Notice, { tone: 'warning', role: 'alert', text: 'Now', 'data-testid': 'x' } as never);
    expect(screen.getByRole('alert')).toBe(screen.getByTestId('x'));
  });

  it('shows title, rich text and the action as a button', async () => {
    const onAct = vi.fn();
    render(Harness, { tone: 'warning', title: 'One address waits', onAct });
    const box = screen.getByRole('status');
    expect(box).toHaveTextContent('One address waits');
    expect(box).toHaveTextContent('Two sign-ins came from far apart.');
    await fireEvent.click(screen.getByRole('button', { name: 'Decide' }));
    expect(onAct).toHaveBeenCalledOnce();
  });

  it('can be dismissed only when the caller handles it', async () => {
    const { unmount } = render(Notice, { text: 'a' });
    expect(screen.queryByRole('button')).toBeNull();
    unmount();
    const onDismiss = vi.fn();
    render(Notice, { text: 'a', onDismiss, dismissLabel: 'Dismiss usage banner' });
    await fireEvent.click(screen.getByRole('button', { name: 'Dismiss usage banner' }));
    expect(onDismiss).toHaveBeenCalledOnce();
  });

  it('is a strip without side edges as a bar, and tighter when compact', () => {
    const { unmount } = render(Notice, { text: 'a', bar: true });
    expect(screen.getByRole('status')).toHaveClass('rounded-none', 'border-x-0', 'border-t-0');
    unmount();
    render(Notice, { text: 'a', compact: true });
    expect(screen.getByRole('status')).toHaveClass('px-3', 'py-2');
  });
});
