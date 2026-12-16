<script lang="ts">
  import { onMount } from 'svelte';
  import { shortcutsStore, type Shortcut } from '$lib/stores/shortcuts';
  import { formatKey } from '$lib/utils/keyboard';

  /**
   * The keys of this page that have no place on a control (moving through rows, opening one, tabs),
   * at the end of every page. The ones on a button or a field show there.
   */
  const { active } = shortcutsStore;

  let hints = $state.raw<{ keys: string[]; text: string }[]>([]);

  function read(list: Shortcut[]): { keys: string[]; text: string }[] {
    const taken = new Set<string>();
    const byText = new Map<string, string[]>();
    for (const s of list) {
      const key = s.display ?? s.combo;
      // The first one with a key answers it, as in the key handler.
      if (s.scope === 'global' || !s.hint || s.shown?.() === false || taken.has(key)) continue;
      taken.add(key);
      if (s.onControl?.()) continue;
      byText.set(s.hint, [...(byText.get(s.hint) ?? []), s.display ?? formatKey(s.combo)]);
    }
    return [...byText].map(([text, keys]) => ({ text, keys }));
  }

  onMount(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const update = () => {
      timer = null;
      const next = read($active);
      if (JSON.stringify(next) !== JSON.stringify(hints)) hints = next;
    };
    const later = () => {
      timer ??= setTimeout(update, 150);
    };
    // Rows and controls come and go with the data, which the registry does not know about.
    const observer = new MutationObserver(later);
    observer.observe(document.body, { childList: true, subtree: true });
    const stop = active.subscribe(later);
    return () => {
      observer.disconnect();
      stop();
      if (timer) clearTimeout(timer);
    };
  });

  const kbd = 'rounded border border-b-2 border-border bg-muted px-1 font-mono text-[10px]';
</script>

{#if $shortcutsStore.singleKeys && hints.length > 0}
  <p
    data-testid="key-hints"
    class="flex flex-wrap items-center gap-x-4 gap-y-1 px-8 pb-4 text-xs text-muted-foreground max-md:hidden"
  >
    {#each hints as hint (hint.text)}
      <span class="inline-flex items-center gap-1">
        {#each hint.keys as key (key)}<kbd class={kbd}>{key}</kbd>{/each}
        {hint.text}
      </span>
    {/each}
    <button type="button" class="inline-flex items-center gap-1 rounded-sm hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onclick={shortcutsStore.openHelpModal}>
      <kbd class={kbd}>?</kbd>
      all shortcuts
    </button>
  </p>
{/if}
