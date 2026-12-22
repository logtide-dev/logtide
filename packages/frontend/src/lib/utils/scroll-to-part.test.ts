import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { scrollToPart } from './scroll-to-part';

let resized: () => void = () => {};
const disconnect = vi.fn();
const scroll = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  scroll.mockReset();
  disconnect.mockReset();
  vi.stubGlobal('ResizeObserver', class {
    constructor(run: () => void) { resized = run; }
    observe() {}
    disconnect = disconnect;
  });
  document.body.innerHTML = '<section id="part" tabindex="-1"></section>';
  document.getElementById('part')!.scrollIntoView = scroll;
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('scrollToPart', () => {
  it('goes to the part, gives it the focus and stays there while the page above still grows', () => {
    scrollToPart('part');
    vi.advanceTimersByTime(1);
    expect(scroll).toHaveBeenCalledTimes(1);
    expect(document.activeElement?.id).toBe('part');
    resized();
    expect(scroll).toHaveBeenCalledTimes(2);
    vi.advanceTimersByTime(5_000);
    expect(disconnect).toHaveBeenCalled();
  });

  it('lets go as soon as somebody scrolls', () => {
    scrollToPart('part');
    vi.advanceTimersByTime(1);
    window.dispatchEvent(new Event('wheel'));
    expect(disconnect).toHaveBeenCalled();
  });

  it('does nothing when it was called off before it started', () => {
    scrollToPart('part')();
    vi.advanceTimersByTime(10);
    expect(scroll).not.toHaveBeenCalled();
  });
});
