<!--
  The header of every security page: title, one line, the scope, one main action, the rest in "...".
  The pages of the section have its tabs below it. A page inside one has none: its breadcrumb leads back.
-->
<script lang="ts">
  import type { ComponentProps, Snippet } from 'svelte';
  import { page } from '$app/state';
  import { activeNavPage, flatNavItems } from '$lib/nav/nav-items';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import LinkTabs from '$lib/components/app/LinkTabs.svelte';
  import MoreActions from '$lib/components/app/MoreActions.svelte';
  import type { MoreAction } from '$lib/components/app/more-actions';

  interface Props {
    section: 'detections' | 'rules' | 'entities' | 'coverage';
    /** Title of a page inside a tab. The page of a tab has the title of its section. */
    title?: string;
    description?: string;
    breadcrumbs?: ComponentProps<typeof PageHeader>['breadcrumbs'];
    meta?: Snippet;
    /** Projects, time and refresh, where the explore pages have them. */
    scope?: Snippet;
    /** The one main action. */
    primary?: Snippet;
    more?: MoreAction[];
  }

  let { section, title, description, breadcrumbs, meta, scope, primary, more = [] }: Props = $props();

  const entry = $derived(flatNavItems().find((i) => i.id === `security-${section}`)!);
  // svelte-check sees two copies of the Snippet type, as in the tables.
  const asSnippet = (s: unknown) => s as Snippet;
  const inside = $derived(!!breadcrumbs);
  /** Few actions stay at the right of the title: the menu alone at every width, a button from tablets up. */
  const beside = $derived(scope ? undefined : primary ? 'md' : 'always');
</script>

{#snippet actions()}
  <div class="flex flex-wrap items-center justify-end gap-2 print:hidden {beside === 'always' ? '' : 'max-md:w-full'}">
    {@render scope?.()}
    {@render primary?.()}
    <MoreActions actions={more} />
  </div>
{/snippet}

<PageHeader
  title={title ?? entry.label}
  {description}
  {breadcrumbs}
  {meta}
  {beside}
  compact={!inside && !!entry.pages}
  actions={scope || primary || more.length > 0 ? asSnippet(actions) : undefined}
/>
{#if !inside && entry.pages}
  <LinkTabs
    label="{entry.label} pages"
    tabs={entry.pages}
    active={activeNavPage(entry.pages, page.url.pathname)?.id ?? null}
    class="mb-6 mt-4"
  />
{/if}
