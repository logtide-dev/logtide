<!-- The search field of a ListFilters bar. Everything else given to it goes to the input. -->
<script lang="ts">
  import type { HTMLInputAttributes } from 'svelte/elements';
  import Search from '@lucide/svelte/icons/search';
  import { Input } from '$lib/components/ui/input';
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';

  interface Props extends Omit<HTMLInputAttributes, 'type' | 'files' | 'class' | 'value'> {
    /** Accessible name, also the name of the / shortcut. */
    label: string;
    value?: string;
  }

  let { label, value = $bindable(''), ...rest }: Props = $props();
</script>

<div class="relative min-w-56 flex-1 max-md:min-w-0 max-md:basis-full">
  <Search class="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
  <Input
    {@attach shortcutKey(PAGE_KEYS.search, label)}
    type="search"
    class="h-9 pl-9 max-md:h-11"
    aria-label={label}
    bind:value
    {...rest}
  />
</div>
