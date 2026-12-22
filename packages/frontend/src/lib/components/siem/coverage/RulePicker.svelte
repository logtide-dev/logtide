<!-- Finds one rule among the ones already loaded, by typing. The list never shows more than a few of them. -->
<script lang="ts">
  import * as Popover from '$lib/components/ui/popover';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import Plus from '@lucide/svelte/icons/plus';

  interface Props {
    /** Accessible name of the button. */
    label: string;
    rules: Array<{ id: string; title: string }>;
    /** Rules that are there already. */
    taken: string[];
    disabled?: boolean;
    onChoose: (ruleId: string) => void;
  }

  let { label, rules, taken, disabled = false, onChoose }: Props = $props();

  const LIMIT = 20;
  let open = $state(false);
  let search = $state('');

  const found = $derived.by(() => {
    if (!open) return [];
    const there = new Set(taken);
    const text = search.trim().toLowerCase();
    return rules.filter((r) => !there.has(r.id) && (!text || r.title.toLowerCase().includes(text)));
  });

  function choose(id: string) {
    open = false;
    search = '';
    onChoose(id);
  }
</script>

<Popover.Root bind:open>
  <Popover.Trigger>
    {#snippet child({ props })}
      <Button {...props} variant="outline" size="sm" class="h-8 max-md:h-11" aria-label={label} {disabled}>
        <Plus aria-hidden="true" />
        Add a rule
      </Button>
    {/snippet}
  </Popover.Trigger>
  <Popover.Content align="start" class="w-80 max-w-[calc(100vw-1.5rem)] space-y-2 p-2" aria-label={label}>
    <Input type="search" aria-label="Search rules" placeholder="Search rules" bind:value={search} />
    <ul class="max-h-64 overflow-y-auto">
      {#each found.slice(0, LIMIT) as rule (rule.id)}
        <li>
          <button
            type="button"
            class="w-full break-words rounded-sm px-2 py-1.5 text-left text-sm hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-md:min-h-11"
            onclick={() => choose(rule.id)}
          >
            {rule.title}
          </button>
        </li>
      {/each}
    </ul>
    <p class="px-2 text-xs text-muted-foreground" role="status">
      {#if found.length === 0}
        No rules found
      {:else if found.length > LIMIT}
        Search to see more of the {found.length.toLocaleString('en-US')} rules
      {/if}
    </p>
  </Popover.Content>
</Popover.Root>
