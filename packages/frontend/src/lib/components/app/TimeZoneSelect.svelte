<script lang="ts">
  import { Popover, PopoverContent, PopoverTrigger } from '$lib/components/ui/popover';
  import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from '$lib/components/ui/command';
  import { browserTimeZone, currentZoneName, matchesZone, timeZoneOptions, zoneOffset } from '$lib/utils/time-zones';
  import Check from '@lucide/svelte/icons/check';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';

  interface Props {
    /** A zone name, or `browserValue` when that choice is offered. */
    value: string;
    onValueChange: (value: string) => void;
    'aria-label': string;
    /** When set, "Browser default" is offered first and has this value. */
    browserValue?: string;
    disabled?: boolean;
  }

  let { value, onValueChange, 'aria-label': label, browserValue, disabled = false }: Props = $props();

  let open = $state(false);
  let query = $state('');

  const browser = browserTimeZone();

  // Built only while the list is open: some 400 zones, each with its offset.
  const options = $derived.by(() => {
    if (!open) return [];
    const own = value === browserValue ? null : value;
    // One entry per zone, also when the list and the saved value use different names for it.
    const byName = new Map<string, string>();
    for (const zone of [browser, ...timeZoneOptions(own), ...(own ? [own] : [])]) byName.set(currentZoneName(zone), zone);
    const list = [...byName].map(([name, zone]) => ({ value: zone, label: name, zone, offset: zoneOffset(zone) }));
    if (browserValue !== undefined) {
      list.unshift({ value: browserValue, label: 'Browser default', zone: browser, offset: zoneOffset(browser) });
    }
    return list.filter((o) => matchesZone(query, o.zone, o.offset));
  });

  function choose(next: string) {
    open = false;
    onValueChange(next);
  }
</script>

<Popover
  bind:open
  onOpenChange={(next) => {
    if (next) query = '';
  }}
>
  <PopoverTrigger
    role="combobox"
    aria-expanded={open}
    aria-label={label}
    {disabled}
    class="flex h-10 w-full items-center justify-between gap-2 rounded-md border border-input bg-background px-3 py-2 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
  >
    <span class="truncate">{value === browserValue ? 'Browser default' : currentZoneName(value)}</span>
    <ChevronDown class="size-4 shrink-0 opacity-50" aria-hidden="true" />
  </PopoverTrigger>
  <PopoverContent class="w-80 max-w-[calc(100vw-2rem)] p-0" align="start">
    <Command shouldFilter={false}>
      <CommandInput placeholder="Search by city or offset, e.g. +1" bind:value={query} />
      <CommandList>
        {#if options.length === 0}
          <CommandEmpty>No time zone found.</CommandEmpty>
        {/if}
        {#each options as option (option.value)}
          <CommandItem value={option.value} onSelect={() => choose(option.value)} class="cursor-pointer gap-2">
            <Check class="size-4 shrink-0 {option.value === value ? '' : 'invisible'}" aria-hidden="true" />
            <span class="min-w-0 flex-1 truncate">{option.label}</span>
            <span class="text-xs tabular-nums text-muted-foreground">{option.offset}</span>
          </CommandItem>
        {/each}
      </CommandList>
    </Command>
  </PopoverContent>
</Popover>
