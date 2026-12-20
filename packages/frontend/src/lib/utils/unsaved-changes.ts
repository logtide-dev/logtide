import { onMount } from 'svelte';
import { beforeNavigate } from '$app/navigation';

export const UNSAVED_CHANGES_MESSAGE = 'You have unsaved changes. Leave and discard them?';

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
 * Asks before the user leaves a page with unsaved changes: sidebar links and browser back through
 * SvelteKit's beforeNavigate, reload and tab close through beforeunload. Call during component init.
 */
export function guardUnsavedChanges(isDirty: () => boolean, message: string = UNSAVED_CHANGES_MESSAGE): void {
  beforeNavigate((nav) => {
    if (!isDirty() || !leavesPage(nav.from, nav.to)) return;
    // The browser shows its own prompt for a reload or a close; cancelling hands it over.
    if (nav.willUnload) {
      nav.cancel();
      return;
    }
    if (!window.confirm(message)) nav.cancel();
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

/** Asks to discard unsaved changes in place (a Cancel button). True when it is fine to go on. */
export function confirmDiscard(isDirty: boolean, message: string = UNSAVED_CHANGES_MESSAGE): boolean {
  return !isDirty || window.confirm(message);
}
