<script lang="ts">
  import { changedParts, lineDiff } from './diff';

  interface Props {
    before: string | null;
    after: string | null;
    /** Headings of the two texts when they are too long to compare. */
    labels?: [string, string];
  }

  let { before, after, labels }: Props = $props();

  const parts = $derived(before !== null && after !== null ? changedParts(before, after) : []);
  const diff = $derived(before !== null && after !== null ? lineDiff(before, after) : null);

  const SIGN = { same: ' ', added: '+', removed: '-' };
  const TONE = { same: '', added: 'bg-success/15', removed: 'bg-destructive/15' };
</script>

<div class="space-y-2">
  {#if parts.length > 0}
    <p class="text-sm"><span class="font-medium">What changes:</span> {parts.join(', ')}.</p>
  {/if}
  {#if diff}
    <p class="text-xs text-muted-foreground">Lines marked + are new, lines marked - go away.</p>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <pre
      tabindex="0"
      aria-label="Difference between the two versions"
      class="relative max-h-96 overflow-auto rounded-md border bg-muted/30 py-2 font-mono text-xs focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{#each diff as line, i (i)}<span
          class="block px-3 {TONE[line.kind]}"
          data-kind={line.kind}><span aria-hidden="true">{SIGN[line.kind]} </span>{#if line.kind !== 'same'}<span class="sr-only">{line.kind}: </span>{/if}{line.text}</span>{/each}</pre>
  {:else}
    {#if before !== null && after !== null}
      <p class="text-sm text-muted-foreground">The rule is too long to compare line by line. Both versions follow.</p>
    {/if}
    {#each [[labels?.[0] ?? 'Now', before], [labels?.[1] ?? (before === null ? 'The new rule' : 'After the sync'), after]] as [label, text] (label)}
      {#if text !== null}
        <div>
          <p class="text-xs font-medium text-muted-foreground">{label}</p>
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <pre tabindex="0" class="max-h-96 overflow-auto rounded-md border bg-muted/30 p-3 font-mono text-xs">{text}</pre>
        </div>
      {/if}
    {/each}
  {/if}
</div>
