<script lang="ts">
  import { SvelteSet } from 'svelte/reactivity';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import ListFilter from '@lucide/svelte/icons/list-filter';
  import Ban from '@lucide/svelte/icons/ban';
  import Columns3 from '@lucide/svelte/icons/columns-3';
  import Pin from '@lucide/svelte/icons/pin';
  import { Button } from '$lib/components/ui/button';
  import CopyButton from './CopyButton.svelte';
  import IconTip from './IconTip.svelte';

  interface Props {
    data: Record<string, unknown>;
    onFilter?: (path: string, value: unknown, negate: boolean) => void;
    onAddColumn?: (path: string) => void;
    /** Pin toggle on top level rows (keys the caller can resolve on its own). */
    onPin?: (path: string) => void;
    /** Keys currently pinned; drives the toggle state. */
    pinned?: string[];
    /** Per-field copy value / copy path buttons. Off where the caller offers a single copy action. */
    showCopy?: boolean;
    /**
     * Narrow containers (the 380px span panel): fixed key column, the value takes the rest and the
     * actions float over the right edge of the row on hover or focus instead of reserving a column.
     */
    compact?: boolean;
  }

  let { data, onFilter, onAddColumn, onPin, pinned = [], showCopy = true, compact = false }: Props = $props();

  /** Objects nested deeper than this render as a JSON string leaf. */
  const MAX_DEPTH = 8;
  /** Rows at this depth and shallower start expanded. */
  const DEFAULT_EXPANDED_DEPTH = 1;

  // Paths whose expansion differs from the default for their depth.
  const toggled = new SvelteSet<string>();

  function isContainer(value: unknown): value is Record<string, unknown> | unknown[] {
    return typeof value === 'object' && value !== null;
  }

  function isPrimitive(value: unknown): boolean {
    return !isContainer(value);
  }

  function entriesOf(value: Record<string, unknown> | unknown[]): [string, unknown][] {
    return Array.isArray(value)
      ? value.map((v, i) => [String(i), v] as [string, unknown])
      : Object.entries(value);
  }

  /** A container row that can be expanded into child rows. */
  function expandable(value: unknown, depth: number): value is Record<string, unknown> | unknown[] {
    if (!isContainer(value) || depth >= MAX_DEPTH) return false;
    if (Array.isArray(value)) return value.length > 0 && !value.every(isPrimitive);
    return Object.keys(value).length > 0;
  }

  function isExpanded(path: string, depth: number): boolean {
    return (depth <= DEFAULT_EXPANDED_DEPTH) !== toggled.has(path);
  }

  function toggle(path: string) {
    if (toggled.has(path)) toggled.delete(path);
    else toggled.add(path);
  }

  function joinPath(parent: string, key: string): string {
    return parent ? `${parent}.${key}` : key;
  }

  function safeJson(value: unknown, space: number): string {
    try {
      return JSON.stringify(value, null, space) ?? String(value);
    } catch {
      return String(value);
    }
  }

  function display(value: unknown): string {
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return safeJson(value, 0);
  }

  function copyText(value: unknown): string {
    if (typeof value === 'string') return value;
    if (isContainer(value)) return safeJson(value, 2);
    return String(value);
  }

  /**
   * Splits a key after ".", "_" and "-" and at camelCase boundaries, so a
   * narrow column wraps between words. Only a single word wider than the
   * column is cut inside (overflow-wrap: anywhere), so the table never
   * overflows its panel.
   */
  function keyParts(key: string): string[] {
    return key.split(/(?<=[._-])|(?<=[a-z0-9])(?=[A-Z])/);
  }

  const actionsInline = 'opacity-0 transition-opacity focus-within:opacity-100 group-hover:opacity-100';
  // Hover-capable devices: overlaid at the row's right edge on a solid card background, inert while hidden.
  // Devices without hover: a wrapped row on its own line below the value (buttons are 32px), never an overlay.
  const actionsOverlay = [
    'absolute right-0 top-0 bg-card opacity-0 pointer-events-none shadow-[-8px_0_8px_hsl(var(--card))] transition-opacity',
    'focus-within:pointer-events-auto focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100',
    '[@media(hover:none)]:static [@media(hover:none)]:mt-1 [@media(hover:none)]:flex [@media(hover:none)]:flex-wrap',
    '[@media(hover:none)]:justify-start [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100 [@media(hover:none)]:shadow-none',
  ].join(' ');

  const rows = $derived(entriesOf(data ?? {}));
</script>

{#snippet actions(value: unknown, path: string, depth: number, underArray: boolean)}
    <span data-row-actions class="inline-flex items-center {compact ? actionsOverlay : actionsInline}">
      {#if showCopy}
        <CopyButton value={copyText(value)} ariaLabel="Copy value" tooltip="Copy value" />
        <CopyButton value={path} ariaLabel="Copy path" tooltip="Copy field path ({path})" />
      {/if}
      {#if onFilter && !underArray}
        <IconTip label="Show only logs with this value">
          {#snippet trigger({ props })}
            <Button
              {...props}
              variant="ghost"
              size="icon"
              class="size-8"
              aria-label="Filter by {path}"
              onclick={() => onFilter(path, value, false)}
            >
              <ListFilter />
            </Button>
          {/snippet}
        </IconTip>
        <IconTip label="Hide logs with this value">
          {#snippet trigger({ props })}
            <Button
              {...props}
              variant="ghost"
              size="icon"
              class="size-8"
              aria-label="Exclude {path}"
              onclick={() => onFilter(path, value, true)}
            >
              <Ban />
            </Button>
          {/snippet}
        </IconTip>
      {/if}
      {#if onPin && depth === 0 && !underArray}
        {@const isPinned = pinned.includes(path)}
        <IconTip label={isPinned ? 'Unpin from the waterfall' : 'Pin as a column in the waterfall'}>
          {#snippet trigger({ props })}
            <Button
              {...props}
              variant="ghost"
              size="icon"
              class="size-8 {isPinned ? 'text-primary-text' : ''}"
              aria-label={isPinned ? `Unpin ${path}` : `Pin ${path}`}
              aria-pressed={isPinned}
              onclick={() => onPin(path)}
            >
              <Pin />
            </Button>
          {/snippet}
        </IconTip>
      {/if}
      {#if onAddColumn && !underArray}
        <IconTip label="Add as a column to the log list">
          {#snippet trigger({ props })}
            <Button
              {...props}
              variant="ghost"
              size="icon"
              class="size-8"
              aria-label="Add {path} as column"
              onclick={() => onAddColumn(path)}
            >
              <Columns3 />
            </Button>
          {/snippet}
        </IconTip>
      {/if}
    </span>
{/snippet}

<!-- `underArray`: the row sits below an array (errors.0.code). No engine matches such paths, so those rows offer Copy only. -->
{#snippet node(key: string, value: unknown, path: string, depth: number, underArray: boolean)}
  {#if expandable(value, depth)}
    {@const open = isExpanded(path, depth)}
    <tr class="border-b border-border/60 last:border-0">
      <td colspan="3" class="py-1 pr-2" style="padding-left: {depth * 16}px">
        <button
          type="button"
          class="flex items-center gap-1 rounded-sm font-mono text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          aria-expanded={open}
          onclick={() => toggle(path)}
        >
          <ChevronRight class="size-3.5 shrink-0 transition-transform {open ? 'rotate-90' : ''}" aria-hidden="true" />
          <span>{key}</span>
          <span class="text-muted-foreground">{Array.isArray(value) ? `[${value.length}]` : '{...}'}</span>
        </button>
      </td>
    </tr>
    {#if open}
      {#each entriesOf(value) as [childKey, childValue] (childKey)}
        {@render node(childKey, childValue, joinPath(path, childKey), depth + 1, underArray || Array.isArray(value))}
      {/each}
    {/if}
  {:else}
    <tr class="group border-b border-border/60 align-top last:border-0">
      <td class="py-1 pr-3 font-mono text-xs text-muted-foreground {compact ? 'w-[140px] min-w-[140px] max-w-[140px]' : 'w-[35%] min-w-24'}" style="padding-left: {depth * 16 + 18}px">
        <span class="[overflow-wrap:anywhere]">{#each keyParts(key) as part, i (i)}{#if i > 0}<wbr />{/if}{part}{/each}</span>
      </td>
      <td class="py-1 pr-2 font-mono text-xs {compact ? 'relative w-full' : ''}">
        {#if value === null}
          <span class="text-muted-foreground">null</span>
        {:else}
          <span class="line-clamp-3 {compact ? '[overflow-wrap:anywhere]' : 'break-all'}">{display(value)}</span>
        {/if}
        {#if compact}
          {@render actions(value, path, depth, underArray)}
        {/if}
      </td>
      {#if !compact}
        <td class="w-px whitespace-nowrap py-0.5 text-right">
          {@render actions(value, path, depth, underArray)}
        </td>
      {/if}
    </tr>
  {/if}
{/snippet}

{#if rows.length === 0}
  <p class="py-2 text-sm text-muted-foreground">No metadata</p>
{:else}
  <table class="w-full border-collapse text-left">
    <tbody>
      {#each rows as [key, value] (key)}
        {@render node(key, value, key, 0, false)}
      {/each}
    </tbody>
  </table>
{/if}
