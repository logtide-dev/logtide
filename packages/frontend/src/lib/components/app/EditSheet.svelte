<!--
  The side panel where the values a page shows are changed. The page itself is for reading.
  Everything in it is saved together, and it never closes over unsaved changes without asking.
-->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import * as Sheet from '$lib/components/ui/sheet';
  import { Button } from '$lib/components/ui/button';
  import UnsavedChangesDialog from '$lib/components/app/UnsavedChangesDialog.svelte';
  import { guardUnsavedChanges } from '$lib/utils/unsaved-changes';
  import X from '@lucide/svelte/icons/x';

  interface Props {
    open: boolean;
    title: string;
    description?: string;
    /** Something in it is not saved. */
    dirty: boolean;
    /** A save is on its way: it stays open. */
    busy?: boolean;
    /** For forms with two columns or long rows. */
    wide?: boolean;
    children: Snippet;
    /** The buttons, always in sight. */
    footer: Snippet;
  }

  let { open = $bindable(false), title, description, dirty, busy = false, wide = false, children, footer }: Props = $props();

  let panel = $state<HTMLElement | null>(null);
  let pending = $state<(() => void) | null>(null);

  guardUnsavedChanges(
    () => open && dirty,
    (proceed) => (pending = proceed),
  );

  /** Closes the panel, after asking when something would be lost, and then does the rest. */
  export function leave(then?: () => void) {
    if (busy) return;
    const go = () => {
      open = false;
      then?.();
    };
    if (dirty) pending = go;
    else go();
  }
</script>

<Sheet.Root bind:open={() => open, (v) => (v ? (open = true) : leave())}>
  <Sheet.Content
    bind:ref={panel}
    tabindex={-1}
    class="w-full gap-0 p-0 outline-none {wide ? 'sm:max-w-3xl' : 'sm:max-w-xl'}"
    onOpenAutoFocus={(e) => {
      e.preventDefault();
      panel?.focus();
    }}
  >
    <header class="sticky top-0 z-10 flex items-start gap-3 border-b bg-background px-4 py-3">
      <div class="min-w-0 flex-1">
        <Sheet.Title class="break-words text-lg font-semibold">{title}</Sheet.Title>
        {#if description}<Sheet.Description class="break-words text-sm">{description}</Sheet.Description>{/if}
      </div>
      <Button variant="ghost" size="icon" class="size-9 shrink-0 max-md:size-11" aria-label="Close" onclick={() => leave()}>
        <X aria-hidden="true" />
      </Button>
    </header>
    <div class="flex-1 p-4">{@render children()}</div>
    <footer class="sticky bottom-0 z-10 flex flex-wrap items-center gap-2 border-t bg-background px-4 py-3">
      {@render footer()}
    </footer>
  </Sheet.Content>
</Sheet.Root>

<UnsavedChangesDialog bind:pending />
