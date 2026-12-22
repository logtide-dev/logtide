<!--
  The header of every security page: title, one line, the scope, one main action, the rest in "...".
  A page of the menu takes its title from there. A page inside one has its own, and a breadcrumb that leads back.
-->
<script lang="ts">
  import type { ComponentProps, Snippet } from 'svelte';
  import { flatNavItems } from '$lib/nav/nav-items';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import MoreActions from '$lib/components/app/MoreActions.svelte';
  import type { MoreAction } from '$lib/components/app/more-actions';

  interface Props {
    /** The entry of the menu this page is, or belongs to. */
    section:
      | 'detections'
      | 'entities'
      | 'rules'
      | 'detectors'
      | 'exceptions'
      | 'coverage'
      | 'compliance'
      | 'log-sources'
      | 'sources';
    /** Title of a page inside an entry. The page of the entry itself has its name. */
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
  title={title ?? entry.title ?? entry.label}
  {description}
  {breadcrumbs}
  {meta}
  {beside}
  actions={scope || primary || more.length > 0 ? asSnippet(actions) : undefined}
/>
