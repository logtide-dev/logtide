import { describe, it, expect } from 'vitest';
import { render, fireEvent } from '@testing-library/svelte';
import RefreshIcon from './RefreshIcon.svelte';

const icon = (c: HTMLElement) => c.querySelector<HTMLElement>('[aria-hidden]')!;
const spinning = (c: HTMLElement) => icon(c).hasAttribute('data-spinning');

describe('RefreshIcon', () => {
  it('turns once for a press, even when the answer is immediate', async () => {
    const button = document.createElement('button');
    document.body.appendChild(button);
    render(RefreshIcon, { target: button });
    expect(spinning(button)).toBe(false);
    await fireEvent.click(button);
    expect(spinning(button)).toBe(true);
    await fireEvent(icon(button), new Event('animationiteration', { bubbles: true }));
    expect(spinning(button)).toBe(false);
  });

  it('turns the icon itself, so a margin does not move the centre', () => {
    const { container } = render(RefreshIcon, { busy: true, class: 'mr-2 size-4' });
    expect(icon(container).className).not.toContain('animate-');
    expect(container.querySelector('svg')!.getAttribute('class')).toContain('animate-[spin');
  });

  it('keeps turning while the reload runs', async () => {
    const { container, rerender } = render(RefreshIcon, { busy: true });
    expect(spinning(container)).toBe(true);
    await fireEvent(icon(container), new Event('animationiteration', { bubbles: true }));
    expect(spinning(container)).toBe(true);
    await rerender({ busy: false });
    expect(spinning(container)).toBe(true);
    await fireEvent(icon(container), new Event('animationiteration', { bubbles: true }));
    expect(spinning(container)).toBe(false);
  });
});
