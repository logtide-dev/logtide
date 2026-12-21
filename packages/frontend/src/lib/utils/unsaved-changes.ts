import { onMount } from 'svelte';
import { beforeNavigate, goto } from '$app/navigation';

export const UNSAVED_CHANGES_TITLE = 'Discard unsaved changes?';
export const UNSAVED_CHANGES_MESSAGE = 'You have unsaved changes. If you leave now they will be lost.';
export const UNSAVED_CHANGES_CONFIRM_LABEL = 'Leave and discard';

interface LeaveTarget {
  url: { pathname: string };
}

/**
 * True when leaving would throw away unsaved work. A navigation that only changes the query string of
 * the same page (the URL sync of the page itself) keeps the page and its draft, so it never asks.
 */
export function leavesPage(from: LeaveTarget | null | undefined, to: LeaveTarget | null | undefined): boolean {
  if (!to || !from) return true;
  return to.url.pathname !== from.url.pathname;
}

/**
 * Guards a page with unsaved changes. Sidebar links and browser back are cancelled and handed to `ask`,
 * which opens the confirm dialog and keeps the callback; calling it completes the navigation. Reload and
 * tab close go through the browser's own beforeunload prompt. Call during component init.
 */
export function guardUnsavedChanges(isDirty: () => boolean, ask: (proceed: () => void) => void): void {
  let bypass = false;

  beforeNavigate((nav) => {
    if (bypass) {
      bypass = false;
      return;
    }
    if (!isDirty() || !leavesPage(nav.from, nav.to)) return;
    nav.cancel();
    // The browser shows its own prompt for a reload or a close; cancelling hands it over.
    if (nav.willUnload || !nav.to) return;
    const target = nav.to.url;
    ask(() => {
      bypass = true;
      void goto(target.pathname + target.search + target.hash);
    });
  });

  onMount(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!isDirty()) return;
      event.preventDefault();
      // Some browsers need a return value to show the prompt.
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  });
}
