const HOLD_MS = 5_000;
const TOUCHED = ['wheel', 'touchstart', 'pointerdown', 'keydown'] as const;

/**
 * Brings a part of the page to the top, for an address that names it, and keeps
 * it there while what is above it still loads. It lets go as soon as somebody
 * scrolls, clicks or types. Returns the way to let go earlier.
 */
export function scrollToPart(id: string): () => void {
  let observer: ResizeObserver | undefined;
  const show = () => document.getElementById(id)?.scrollIntoView?.({ block: 'start' });

  function stop() {
    clearTimeout(start);
    clearTimeout(end);
    observer?.disconnect();
    for (const type of TOUCHED) window.removeEventListener(type, stop, true);
  }

  // After the router, which goes to the top of a page it opens.
  const start = setTimeout(() => {
    show();
    document.getElementById(id)?.focus({ preventScroll: true });
    if (typeof ResizeObserver === 'undefined') return;
    observer = new ResizeObserver(show);
    observer.observe(document.body);
  });
  const end = setTimeout(stop, HOLD_MS);
  for (const type of TOUCHED) window.addEventListener(type, stop, { capture: true, passive: true });
  return stop;
}
