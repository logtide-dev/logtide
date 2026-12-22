<!-- In the order a person needs it: what to confirm, what is confirmed, and below them what few ever touch. -->
<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import type { Snippet } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { projectsAPI } from '$lib/api/projects';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import SegmentedControl from '$lib/components/siem/shared/SegmentedControl.svelte';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import { Button } from '$lib/components/ui/button';
  import Plus from '@lucide/svelte/icons/plus';
  import ServiceMappings from '$lib/components/siem/log-sources/ServiceMappings.svelte';
  import FieldNames from '$lib/components/siem/log-sources/FieldNames.svelte';
  import ProxyAddresses from '$lib/components/siem/log-sources/ProxyAddresses.svelte';

  let projects = $state<Array<{ id: string; name: string }>>([]);
  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');

  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  const canManage = $derived(
    $currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin'
  );
  type Fine = 'fields' | 'proxies';
  const asked = $derived(page.url.searchParams.get('tab'));
  const fine = $derived<Fine>(asked === 'proxies' ? 'proxies' : 'fields');

  let mappings = $state<ReturnType<typeof ServiceMappings>>();
  let fineSection = $state<HTMLElement | null>(null);

  // An address that names one of the two at the bottom opens there, once.
  let placed = false;
  $effect(() => {
    if (!fineSection || placed) return;
    placed = true;
    if (asked === 'fields' || asked === 'proxies') fineSection.scrollIntoView?.({ block: 'start' });
  });

  $effect(() => {
    const org = $currentOrganization;
    if (!browser || !org) return;
    projectsAPI
      .getProjects(org.id)
      .then((res) => (projects = res.projects.map((p) => ({ id: p.id, name: p.name }))))
      .catch(() => (projects = []));
  });

  function choose(value: Fine) {
    goto(`?tab=${value}`, { replaceState: true, keepFocus: true, noScroll: true });
  }

  // svelte-check sees two copies of the Snippet type.
  const asSnippet = (s: unknown) => s as Snippet;
</script>

<svelte:head>
  <title>Log sources - LogTide</title>
</svelte:head>

{#snippet addButton()}
  <Button {@attach shortcutKey(PAGE_KEYS.create, 'Add log source')} size="sm" class="max-md:h-11 max-md:flex-1" onclick={() => mappings?.add()}>
    <Plus aria-hidden="true" />
    Add log source
  </Button>
{/snippet}
{#snippet fineTitle()}<h2 class="font-medium">Fine tuning</h2>{/snippet}

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <SecurityHeader
    section="log-sources"
    description="Say what kind of logs each service sends, so that detection rules know where to look."
    primary={canManage ? asSnippet(addButton) : undefined}
  />

  {#if $currentOrganization}
    <div class="space-y-4">
      <ServiceMappings bind:this={mappings} organizationId={$currentOrganization.id} {projects} {canManage} />

      <div bind:this={fineSection} class="scroll-mt-4">
        <ListPanel label="Fine tuning" heading={asSnippet(fineTitle)} note="Only when a rule misses something it should find">
          {#snippet controls()}
            <SegmentedControl
              label="Fine tuning"
              options={[
                { value: 'fields', label: 'Field names' },
                { value: 'proxies', label: 'Proxies' },
              ]}
              value={fine}
              onChange={choose}
            />
          {/snippet}
          {#if fine === 'fields'}
            <FieldNames organizationId={$currentOrganization.id} {projects} {canManage} />
          {:else}
            <ProxyAddresses organizationId={$currentOrganization.id} {canManage} />
          {/if}
        </ListPanel>
      </div>
    </div>
  {/if}
</div>
