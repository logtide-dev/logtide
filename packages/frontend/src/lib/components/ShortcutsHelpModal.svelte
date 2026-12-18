<script lang="ts">
  import { shortcutsStore, type Shortcut } from '$lib/stores/shortcuts';
  import { formatKey } from '$lib/utils/keyboard';
  import * as Dialog from '$lib/components/ui/dialog';
  import Switch from '$lib/components/ui/switch/switch.svelte';
  import { Separator } from '$lib/components/ui/separator';

  let open = $state(false);
  let active = $state.raw<Shortcut[]>([]);
  let singleKeys = $state(true);
  // What the page can do is read when the dialog opens.
  const sections = $derived(open ? sectionsOf(active) : []);

  function sectionsOf(all: Shortcut[]): { title: string; items: Shortcut[] }[] {
    const seen = new Set<string>();
    const listed = all.filter((s) => {
      if (s.combo === 'escape' || s.shown?.() === false) return false;
      // Two controls with the same key: the first one answers.
      const key = s.display ?? s.combo;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return [
      { title: 'On this page', items: listed.filter((s) => s.scope !== 'global') },
      { title: 'Everywhere', items: listed.filter((s) => s.scope === 'global' && s.category !== 'navigation') },
      { title: 'Go to', items: listed.filter((s) => s.scope === 'global' && s.category === 'navigation') },
    ].filter((section) => section.items.length > 0);
  }

  $effect(() => {
    const unsubscribe = shortcutsStore.subscribe((s) => {
      open = s.helpModalOpen;
      singleKeys = s.singleKeys;
    });
    return unsubscribe;
  });

  $effect(() => {
    const unsubscribe = shortcutsStore.active.subscribe((list) => {
      active = list;
    });
    return unsubscribe;
  });

  function handleOpenChange(newOpen: boolean) {
    if (newOpen) {
      shortcutsStore.openHelpModal();
    } else {
      shortcutsStore.closeHelpModal();
    }
  }
</script>

<Dialog.Root {open} onOpenChange={handleOpenChange}>
  <Dialog.Content class="max-w-2xl max-h-[80vh] overflow-y-auto">
    <Dialog.Header>
      <Dialog.Title>Keyboard shortcuts</Dialog.Title>
      <Dialog.Description>
        Navigate faster with the keyboard
      </Dialog.Description>
    </Dialog.Header>

    <div class="space-y-5 py-2">
      {#each sections as section, i (section.title)}
        {#if i > 0}<Separator />{/if}
        <section aria-label={section.title}>
          <h3 class="mb-2 text-xs font-semibold text-muted-foreground">{section.title}</h3>
          <div class="grid gap-x-4 sm:grid-cols-2">
            {#each section.items as shortcut (shortcut.id)}
              <div class="flex items-center justify-between gap-3 rounded-md px-3 py-1.5 transition-colors hover:bg-accent/50">
                <span class="min-w-0 text-sm">{shortcut.label}</span>
                <kbd class="inline-flex shrink-0 items-center gap-1 rounded border border-border bg-muted px-2 py-0.5 font-mono text-xs text-muted-foreground">
                  {shortcut.display ?? formatKey(shortcut.combo)}
                </kbd>
              </div>
            {/each}
          </div>
        </section>
      {/each}
    </div>

    <Dialog.Footer class="items-center gap-3 sm:justify-between">
      <label class="flex items-center gap-2 text-sm">
        <Switch checked={singleKeys} onCheckedChange={(on) => shortcutsStore.setSingleKeys(on)} />
        Shortcuts without Ctrl or Cmd
      </label>
      <p class="text-xs text-muted-foreground">
        Press <kbd class="inline-flex items-center px-1.5 py-0.5 rounded border border-border bg-muted text-muted-foreground text-xs font-mono mx-0.5">?</kbd> anytime to show this dialog
      </p>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
