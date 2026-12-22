<!-- What a rule looks for, part by part, in words. -->
<script lang="ts">
  import { readDefinition } from './rule-definition';

  let { detection }: { detection: unknown } = $props();

  const definition = $derived(readDefinition(detection));
</script>

{#if definition.parts.length === 0}
  <p class="text-sm text-muted-foreground">This rule cannot be shown in words. Its text is below.</p>
{:else}
  <div class="space-y-3 text-sm">
    <p>
      {#if definition.single}
        It fires on a log for which all of this is true.
      {:else}
        It fires when this is true: <code class="break-words rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{definition.condition}</code>
      {/if}
      {#if definition.timeframe}Within {definition.timeframe}.{/if}
    </p>
    <ul class="space-y-3">
      {#each definition.parts as part (part.name)}
        <li class="rounded-md border">
          {#if !definition.single}<h4 class="border-b bg-muted/50 px-3 py-1.5 font-mono text-xs font-medium">{part.name}</h4>{/if}
          {#each part.ways as way, w (w)}
            {#if w > 0}<p class="border-y bg-muted/30 px-3 py-1 text-xs text-muted-foreground">or</p>{/if}
            <ul class="divide-y">
              {#each way as item, i (i)}
                <li class="flex flex-wrap items-baseline gap-x-2 gap-y-1 px-3 py-2">
                  {#if item.field}
                    <span class="break-all font-mono text-xs font-medium">{item.field}</span>
                  {:else}
                    <span class="font-medium">The log</span>
                  {/if}
                  <span class="text-muted-foreground">{item.how}{item.values.length > 1 ? (item.all ? ' all of' : ' one of') : ''}</span>
                  {#each item.values as value, v (v)}
                    <span class="max-w-full break-all rounded border bg-background px-1.5 py-0.5 font-mono text-xs">{value}</span>
                  {/each}
                </li>
              {/each}
            </ul>
          {/each}
        </li>
      {/each}
    </ul>
  </div>
{/if}
