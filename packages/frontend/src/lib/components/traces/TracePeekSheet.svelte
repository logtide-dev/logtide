<script lang="ts">
  import { tick, untrack } from 'svelte';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import X from '@lucide/svelte/icons/x';
  import Button from '$lib/components/ui/button/button.svelte';
  import * as Sheet from '$lib/components/ui/sheet';
  import { isTypingTarget } from '$lib/utils/keyboard';
  import TraceView from './TraceView.svelte';
  import type { CreateAlertSeed } from '$lib/components/alerts/span/span-alert-model';

  interface Props {
    /** The trace to peek at; the sheet is closed while null. */
    traceId: string | null;
    projectId: string;
    /** A span of the trace to select once it has loaded; never written to the URL by the sheet. */
    spanId?: string | null;
    onClose: () => void;
    onOpenFull: () => void;
    /** J / K hints of the header: 1 is the next trace, -1 the previous one. */
    onStep: (delta: 1 | -1) => void;
    /** The span panel's "filter traces by this attribute" action; without it the controls are hidden. */
    onFilterTraces?: (path: string, value: unknown, negate: boolean) => void;
    /** The element to focus on close for the trace that was being viewed; the opener is used when this gives none. */
    returnFocusTo?: (traceId: string) => HTMLElement | null;
    /** The header's Create alert action; without it the header offers none. */
    onCreateAlert?: (seed: CreateAlertSeed) => void;
  }

  let { traceId, projectId, spanId = null, onClose, onOpenFull, onStep, onFilterTraces, returnFocusTo, onCreateAlert }: Props = $props();

  let sheetEl = $state<HTMLElement | null>(null);
  // Kept while the sheet slides out, so the animation does not run on an empty body.
  let shownId = $state<string | null>(untrack(() => traceId));
  // The span goes with it: clearing it on close would change the view's key and load the trace again while it slides out.
  let shownSpanId = $state<string | null>(untrack(() => spanId));
  $effect(() => {
    if (traceId) {
      shownId = traceId;
      shownSpanId = spanId;
    }
  });

  // Where focus was when the sheet opened; given back on close unless that element is gone.
  let opener: HTMLElement | null = null;
  let wasOpen = false;
  $effect.pre(() => {
    const open = traceId !== null;
    if (open && !wasOpen) opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    wasOpen = open;
  });

  // A step to another trace remounts the embedded view, which drops a focus that was inside it to the
  // body; the embedded keys only work with the focus in the sheet, so it goes back to the sheet itself.
  let lastSeenId: string | null = null;
  let focusWasInside = false;
  $effect.pre(() => {
    const id = traceId;
    if (id !== null && lastSeenId !== null && id !== lastSeenId) {
      focusWasInside = !!sheetEl && sheetEl.contains(document.activeElement);
    } else {
      focusWasInside = false;
    }
  });
  $effect(() => {
    const id = traceId;
    if (id === null) return;
    const stepped = lastSeenId !== null && id !== lastSeenId;
    lastSeenId = id;
    if (!stepped || !focusWasInside) return;
    focusWasInside = false;
    void tick().then(() => {
      if (sheetEl && !sheetEl.contains(document.activeElement)) sheetEl.focus();
    });
  });

  // A non-modal sheet has no focus scope (bits-ui skips it without a trap), so focus is handled here:
  // into the sheet when it opens, back to the opener when it closes.
  let focusedIn = false;
  $effect(() => {
    if (traceId && sheetEl && !focusedIn) {
      focusedIn = true;
      sheetEl.focus();
    } else if (!traceId && focusedIn) {
      focusedIn = false;
      // The row of the trace that was being viewed, which is not the one that opened the sheet after a J or K.
      const row = shownId && returnFocusTo ? returnFocusTo(shownId) : null;
      if (row?.isConnected) row.focus();
      else if (opener?.isConnected) opener.focus();
      opener = null;
    }
  });
  // Fed by the embedded view; the span panel owns the first Escape while it is open.
  let openSpanId = $state<string | null>(null);
  // A new trace remounts the view with no span selected.
  $effect(() => {
    void traceId;
    openSpanId = null;
  });

  const shortId = $derived(shownId && shownId.length > 8 ? shownId.slice(0, 8) : (shownId ?? ''));

  /** An open popup (select list, menu, dialog) that owns the focus; the sheet itself is a dialog and does not count. */
  function popupOpen(): boolean {
    const popup = document.activeElement?.closest('[role="dialog"], [role="listbox"], [role="menu"]');
    return !!popup && !(sheetEl && popup.contains(sheetEl));
  }

  // Window capture listener, registered when the sheet mounts: it runs before the span panel's own
  // capture listener (mounted later), so a span panel that is open is left to close itself first.
  function onKeydown(e: KeyboardEvent) {
    if (e.key !== 'Escape' || !traceId) return;
    if (openSpanId !== null) return;
    if (popupOpen()) return;
    if (e.target instanceof HTMLElement && isTypingTarget(e)) return;
    onClose();
  }

  // Marks the page this sheet belongs to: dialogs, menus and the sheet itself live in portals next to it.
  let anchor = $state<HTMLElement | null>(null);
  let press: { x: number; y: number; popup: boolean } | null = null;
  /** Past this many pixels a press is a drag (zooming a chart, selecting text), not a click outside. */
  const DRAG_PX = 4;

  function onPointerdown(e: PointerEvent) {
    press = { x: e.clientX, y: e.clientY, popup: popupOpen() };
  }

  /**
   * A click on the page behind closes the sheet and does nothing else, so a filter under the pointer
   * is not applied by accident. Rows still switch the sheet to their trace, and links still navigate.
   */
  function onClick(e: MouseEvent) {
    const from = press;
    press = null;
    if (!traceId || e.button !== 0 || !(e.target instanceof Element)) return;
    const page = anchor?.closest('body > *');
    if (!page?.contains(e.target)) return;
    if (e.target.closest('a[href], [data-trace-row], [data-span-row], [role="status"], [role="alert"]')) return;
    // The click that dismisses an open menu of the sheet only dismisses the menu.
    if (from?.popup) return;
    if (from && Math.hypot(e.clientX - from.x, e.clientY - from.y) > DRAG_PX) return;
    e.preventDefault();
    e.stopPropagation();
    onClose();
  }

  function onOpenChange(open: boolean) {
    if (!open) onClose();
  }
</script>

<svelte:window onkeydowncapture={onKeydown} onpointerdowncapture={onPointerdown} onclickcapture={onClick} />
<span bind:this={anchor} hidden></span>

<Sheet.Root open={traceId !== null} {onOpenChange}>
  <Sheet.Content
    bind:ref={sheetEl}
    side="right"
    modal={false}
    tabindex={-1}
    data-testid="trace-peek-sheet"
    style="width: 72vw"
    class="max-w-none gap-0 p-0 sm:max-w-none"
  >
    <header class="flex items-center gap-2 border-b px-4 py-2.5">
      <Sheet.Title class="font-mono text-sm font-semibold">{shortId}</Sheet.Title>
      <Sheet.Description class="sr-only">Peek at the selected trace without leaving the list.</Sheet.Description>
      <Button variant="outline" size="sm" onclick={onOpenFull}>
        <ExternalLink class="size-4" aria-hidden="true" />
        Open full page
      </Button>
      <div class="ml-auto flex items-center gap-2 text-xs text-muted-foreground">
        <button
          type="button"
          class="inline-flex items-center gap-1 rounded hover:text-foreground"
          aria-label="Next trace"
          onclick={() => onStep(1)}
        >
          <kbd class="rounded border border-b-2 border-border bg-muted px-1 font-mono text-[10px]">J</kbd>
          next
        </button>
        <button
          type="button"
          class="inline-flex items-center gap-1 rounded hover:text-foreground"
          aria-label="Previous trace"
          onclick={() => onStep(-1)}
        >
          <kbd class="rounded border border-b-2 border-border bg-muted px-1 font-mono text-[10px]">K</kbd>
          previous
        </button>
        <Button variant="ghost" size="icon" class="size-8" aria-label="Close trace peek" onclick={onClose}>
          <X class="size-4" aria-hidden="true" />
        </Button>
      </div>
    </header>

    <div class="min-h-0 flex-1">
      {#if shownId}
        {#key shownId}
          <TraceView
            embedded
            traceId={shownId}
            {projectId}
            {onClose}
            {onFilterTraces}
            {onCreateAlert}
            initialSpanId={shownSpanId ?? undefined}
            onSpanChange={(id) => (openSpanId = id)}
          />
        {/key}
      {/if}
    </div>
  </Sheet.Content>
</Sheet.Root>
