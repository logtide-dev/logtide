<!-- A quiet link to another page, for the header or the foot of a card. The rule is in Notice.svelte. -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { HTMLAnchorAttributes } from 'svelte/elements';
  import ArrowRight from '@lucide/svelte/icons/arrow-right';
  import ArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
  import { cn } from '$lib/utils';

  interface Props extends HTMLAnchorAttributes {
    href: string;
    children: Snippet;
  }

  let { href, target, rel, class: className, children, ...rest }: Props = $props();

  const outside = $derived(target === '_blank');
</script>

<a
  {href}
  {target}
  rel={rel ?? (outside ? 'noopener noreferrer' : undefined)}
  {...rest}
  class={cn(
    'group inline-flex min-h-6 w-fit max-w-full items-center gap-1 rounded-sm text-sm font-medium text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring',
    className
  )}
>
  <span class="min-w-0">{@render children()}</span>
  {#if outside}
    <ArrowUpRight class="size-3.5 shrink-0" aria-hidden="true" />
  {:else}
    <ArrowRight class="size-3.5 shrink-0 transition-transform group-hover:translate-x-0.5 motion-reduce:transition-none motion-reduce:group-hover:translate-x-0" aria-hidden="true" />
  {/if}
</a>
