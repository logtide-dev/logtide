<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import type { Snippet } from 'svelte';

  interface Crumb {
    label: string;
    href?: string;
  }

  interface Props {
    title: string;
    description?: string;
    appliesTo?: 'you' | 'organization' | 'project' | 'projects' | 'instance';
    breadcrumbs?: Crumb[];
    actions?: Snippet;
    meta?: Snippet;
    /** Tighter gap below the header, for list pages that want content high on the screen. */
    compact?: boolean;
    /** For one or two small actions: they stay at the right of the title, which wraps instead. */
    beside?: 'always' | 'md';
  }

  let { title, description, appliesTo, breadcrumbs, actions, meta, compact = false, beside }: Props = $props();

  const APPLIES_LABELS = {
    you: 'Applies to: You',
    organization: 'Applies to: Organization',
    project: 'Applies to: Project',
    projects: 'Applies to: Selected projects',
    instance: 'Applies to: Instance',
  } as const;
</script>

<header class="{compact ? 'mb-2' : 'mb-6'} space-y-2 {actions ? 'max-md:mb-2' : ''}">
  {#if breadcrumbs && breadcrumbs.length > 0}
    <nav aria-label="Breadcrumb">
      <ol class="flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
        {#each breadcrumbs as crumb, i (i)}
          {@const last = i === breadcrumbs.length - 1}
          <!-- On phones the last crumb repeats the title right below it. -->
          <li class="flex items-center gap-1.5 {last && i > 0 ? 'max-md:hidden' : ''}">
            {#if crumb.href && !last}
              <a
                href={crumb.href}
                class="hover:text-foreground hover:underline"
                {@attach i === breadcrumbs.length - 2 && shortcutKey(PAGE_KEYS.up, `Back to ${crumb.label}`)}
              >{crumb.label}</a>
            {:else}
              <span aria-current={last ? 'page' : undefined} class={last ? 'text-foreground' : ''}>
                {crumb.label}
              </span>
            {/if}
            {#if !last}<span aria-hidden="true" class={i === breadcrumbs.length - 2 ? 'max-md:hidden' : ''}>/</span>{/if}
          </li>
        {/each}
      </ol>
    </nav>
  {/if}

  <div class="flex items-start justify-between gap-4 {beside === 'always' ? '' : 'flex-wrap'}">
    <div class="min-w-0 space-y-1 {beside === 'always' ? 'flex-1' : beside === 'md' ? 'md:flex-1 md:basis-64' : ''}">
      <div class="flex flex-wrap items-center gap-3">
        <h1 class="text-2xl font-semibold tracking-tight">{title}</h1>
        {#if appliesTo}
          <span
            class="inline-flex items-center rounded-full border border-border bg-secondary px-2 py-0.5 text-xs font-medium text-secondary-foreground"
          >
            {APPLIES_LABELS[appliesTo]}
          </span>
        {/if}
        {@render meta?.()}
      </div>
      {#if description}
        <p class="text-sm text-muted-foreground">{description}</p>
      {/if}
    </div>
    {#if actions}
      <div class="flex flex-wrap items-center justify-end gap-2 {beside === 'always' ? 'shrink-0' : 'max-md:w-full'}">
        {@render actions()}
      </div>
    {/if}
  </div>
</header>
