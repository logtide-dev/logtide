<!-- In the order a person needs it: what to confirm, what is confirmed, and below them, closed, what few ever touch. -->
<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import type { Snippet } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { projectsAPI } from '$lib/api/projects';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import FoldSection from '$lib/components/app/FoldSection.svelte';
  import { scrollToPart } from '$lib/utils/scroll-to-part';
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
  let mappings = $state<ReturnType<typeof ServiceMappings>>();
  let fieldsOpen = $state(false);
  let proxiesOpen = $state(false);

  // Links and old addresses name one of the two parts at the bottom.
  const orgId = $derived($currentOrganization?.id);
  $effect(() => {
    const asked = page.url.searchParams.get('tab');
    if (!browser || !orgId || (asked !== 'fields' && asked !== 'proxies')) return;
    if (asked === 'fields') fieldsOpen = true;
    else proxiesOpen = true;
    return scrollToPart(asked === 'fields' ? 'field-names' : 'proxies');
  });

  $effect(() => {
    const org = $currentOrganization;
    if (!browser || !org) return;
    projectsAPI
      .getProjects(org.id)
      .then((res) => (projects = res.projects.map((p) => ({ id: p.id, name: p.name }))))
      .catch(() => (projects = []));
  });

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

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <SecurityHeader
    section="log-sources"
    description="Say what kind of logs each service sends, so that detection rules know where to look."
    primary={canManage ? asSnippet(addButton) : undefined}
  />

  {#if $currentOrganization}
    <div class="space-y-4">
      <ServiceMappings bind:this={mappings} organizationId={$currentOrganization.id} {projects} {canManage} />

      <section aria-labelledby="fine-tuning" class="space-y-3 pt-4">
        <div class="text-sm">
          <h2 id="fine-tuning" class="font-medium">Fine tuning</h2>
          <p class="text-muted-foreground">Only when a rule misses something it should find.</p>
        </div>
        <FoldSection id="field-names" level={3} title="Field names" note="What your logs call the fields that rules ask for" bind:open={fieldsOpen}>
          <FieldNames organizationId={$currentOrganization.id} {projects} {canManage} />
        </FoldSection>
        <FoldSection id="proxies" level={3} title="Proxies" note="Addresses that stand in front of the real client" bind:open={proxiesOpen}>
          <ProxyAddresses organizationId={$currentOrganization.id} {canManage} />
        </FoldSection>
      </section>
    </div>
  {/if}
</div>
