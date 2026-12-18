<script lang="ts">
  import { untrack } from 'svelte';
  import Check from '@lucide/svelte/icons/check';
  import Plus from '@lucide/svelte/icons/plus';
  import X from '@lucide/svelte/icons/x';
  import { Popover, PopoverContent, PopoverTrigger } from '$lib/components/ui/popover';
  import {
    Command,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
  } from '$lib/components/ui/command';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import type { SpanAttributeKey } from '$lib/api/traces';
  import {
    MAX_ATTRIBUTE_KEY_LENGTH,
    MAX_GROUP_BY,
    groupLabel,
    parseGroupBy,
    type GroupDim,
  } from './analyze-model';

  interface Props {
    /** Encoded dimensions, as in the URL (`service`, `attr:http.route`). */
    value: string[];
    /** Called once each time the popover opens; the caller caches per project and range. */
    loadKeys: () => Promise<SpanAttributeKey[]>;
    onChange: (next: string[]) => void;
  }

  let { value, loadKeys, onChange }: Props = $props();

  const LIMIT_REASON = `At most ${MAX_GROUP_BY} group-by fields`;
  const KEY_LENGTH_REASON = `Keys are 1 to ${MAX_ATTRIBUTE_KEY_LENGTH} characters`;
  const BUILTINS: Array<{ encoded: string; dim: GroupDim }> = [
    { encoded: 'service', dim: { field: 'service' } },
    { encoded: 'operation', dim: { field: 'operation' } },
    { encoded: 'kind', dim: { field: 'kind' } },
    { encoded: 'status', dim: { field: 'status' } },
  ];

  interface KeyOption {
    id: string;
    encoded: string;
    label: string;
    count: number;
  }

  let open = $state(false);
  let query = $state('');
  let keys = $state<SpanAttributeKey[]>([]);
  let status = $state<'idle' | 'loading' | 'ready' | 'error'>('idle');
  let navigated = false;
  let ticket = 0;

  const chips = $derived(
    value.flatMap((encoded) => {
      const dim = parseGroupBy([encoded])[0];
      return dim ? [{ encoded, label: groupLabel(dim) }] : [];
    })
  );
  const atLimit = $derived(value.length >= MAX_GROUP_BY);
  const text = $derived(query.trim());
  const tooLong = $derived(text.length > MAX_ATTRIBUTE_KEY_LENGTH);

  const keyOptions = $derived<KeyOption[]>(
    keys.map((k) => {
      const label = k.source === 'resource' ? `resource.${k.key}` : k.key;
      return { id: `${k.source}:${k.key}`, encoded: `attr:${label}`, label, count: k.count };
    })
  );

  const needle = $derived(text.toLowerCase());
  const shownBuiltins = $derived(
    BUILTINS.filter((b) => needle === '' || groupLabel(b.dim).toLowerCase().includes(needle))
  );
  const shownKeys = $derived(
    keyOptions.filter((k) => needle === '' || k.label.toLowerCase().includes(needle))
  );
  const exactMatch = $derived(
    BUILTINS.find((b) => groupLabel(b.dim).toLowerCase() === needle) ??
      keyOptions.find((k) => k.label === text) ??
      null
  );
  const showFree = $derived(text !== '' && !tooLong && !atLimit && exactMatch === null);

  async function load() {
    const mine = ++ticket;
    status = 'loading';
    try {
      const result = await loadKeys();
      if (mine !== ticket) return;
      keys = result;
      status = 'ready';
    } catch {
      if (mine !== ticket) return;
      keys = [];
      status = 'error';
    }
  }

  // One load per open (and per loadKeys identity while open); typing only filters locally.
  $effect(() => {
    if (!open) {
      ticket++;
      untrack(() => {
        query = '';
        navigated = false;
      });
      return;
    }
    void loadKeys;
    untrack(() => void load());
  });

  function toggle(encoded: string) {
    if (value.includes(encoded)) {
      onChange(value.filter((v) => v !== encoded));
      return;
    }
    if (atLimit) return;
    onChange([...value, encoded]);
    query = '';
  }

  function submitFree() {
    if (text === '' || tooLong) return;
    const known = exactMatch;
    if (known) {
      toggle(known.encoded);
      return;
    }
    toggle(`attr:${text}`);
  }

  function onInputKeydown(event: KeyboardEvent) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      navigated = true;
      return;
    }
    if (event.key !== 'Enter') return;
    // After arrow navigation Enter picks the highlighted row; otherwise it adds the typed key.
    if (navigated) return;
    event.preventDefault();
    event.stopPropagation();
    submitFree();
  }

  function onInput() {
    navigated = false;
  }
</script>

<div class="flex min-w-0 flex-wrap items-center gap-1.5">
  {#each chips as chip (chip.encoded)}
    <span
      class="inline-flex h-7 max-w-full items-center gap-1 rounded-md border bg-muted/40 pl-2 pr-0.5 text-xs"
      data-testid="group-by-chip"
    >
      <span class="truncate">{chip.label}</span>
      <button
        type="button"
        class="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-label="Remove {chip.label} from group by"
        onclick={() => onChange(value.filter((v) => v !== chip.encoded))}
      >
        <X class="size-3.5" aria-hidden="true" />
      </button>
    </span>
  {/each}

  <Popover bind:open>
    <PopoverTrigger
      class="inline-flex h-7 items-center gap-1 rounded-md border border-dashed px-2 text-xs text-muted-foreground hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Plus class="size-3.5" aria-hidden="true" />
      Group by
    </PopoverTrigger>
    <PopoverContent class="w-80 p-0" align="start">
      <Command shouldFilter={false}>
        <CommandInput
          placeholder="Search or type an attribute key"
          bind:value={query}
          onkeydown={onInputKeydown}
          oninput={onInput}
        />
        {#if atLimit}
          <p class="border-b px-3 py-1.5 text-xs text-muted-foreground" role="status">{LIMIT_REASON}</p>
        {/if}
        {#if tooLong}
          <p class="border-b px-3 py-1.5 text-xs text-destructive-text" role="alert">{KEY_LENGTH_REASON}</p>
        {/if}
        <CommandList>
          {#if showFree}
            <CommandGroup>
              <CommandItem value="__free__" onSelect={submitFree} class="cursor-pointer">
                <span class="min-w-0 flex-1 truncate">
                  Group by <span class="font-mono">attr:{text}</span>
                </span>
              </CommandItem>
            </CommandGroup>
          {/if}
          {#if shownBuiltins.length > 0}
            <CommandGroup heading="Fields">
              {#each shownBuiltins as b (b.encoded)}
                {@const selected = value.includes(b.encoded)}
                <CommandItem
                  value={`field:${b.encoded}`}
                  disabled={atLimit && !selected}
                  onSelect={() => toggle(b.encoded)}
                  class="cursor-pointer"
                >
                  <span class="min-w-0 flex-1 truncate">{groupLabel(b.dim)}</span>
                  {#if selected}<Check class="size-4 shrink-0 text-primary" aria-hidden="true" />{/if}
                </CommandItem>
              {/each}
            </CommandGroup>
          {/if}
          <CommandGroup heading="Attributes">
            {#if status === 'loading'}
              <div class="space-y-1.5 px-2 py-1.5" aria-busy="true" data-testid="group-by-keys-loading">
                <Skeleton height="1rem" width="100%" />
                <Skeleton height="1rem" width="70%" />
              </div>
            {:else if status === 'error'}
              <div class="flex items-center gap-2 px-2 py-1.5 text-xs text-muted-foreground">
                <span class="min-w-0 flex-1">Could not load attribute keys</span>
                <button
                  type="button"
                  class="rounded px-2 py-1 text-foreground underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  onclick={() => void load()}
                >
                  Retry
                </button>
              </div>
            {:else if shownKeys.length === 0}
              <p class="px-2 py-1.5 text-xs text-muted-foreground">
                {keys.length === 0 ? 'No attribute keys in this range' : 'No matching keys'}
              </p>
            {:else}
              {#each shownKeys as k (k.id)}
                {@const selected = value.includes(k.encoded)}
                <CommandItem
                  value={k.id}
                  disabled={atLimit && !selected}
                  onSelect={() => toggle(k.encoded)}
                  class="cursor-pointer"
                >
                  <span class="min-w-0 flex-1 truncate font-mono text-xs">{k.label}</span>
                  <span class="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {k.count.toLocaleString('en-US')}
                  </span>
                  {#if selected}<Check class="size-4 shrink-0 text-primary" aria-hidden="true" />{/if}
                </CommandItem>
              {/each}
            {/if}
          </CommandGroup>
        </CommandList>
      </Command>
    </PopoverContent>
  </Popover>
</div>
