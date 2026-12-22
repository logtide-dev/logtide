<script lang="ts">
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { projectsAPI } from '$lib/api/projects';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import * as Tabs from '$lib/components/ui/tabs';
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
  const asked = $derived(page.url.searchParams.get('tab'));
  const tab = $derived(asked === 'fields' || asked === 'proxies' ? asked : 'services');

  $effect(() => {
    const org = $currentOrganization;
    if (!browser || !org) return;
    projectsAPI
      .getProjects(org.id)
      .then((res) => (projects = res.projects.map((p) => ({ id: p.id, name: p.name }))))
      .catch(() => (projects = []));
  });

  function choose(value: string) {
    goto(value === 'services' ? page.url.pathname : `?tab=${value}`, {
      replaceState: true,
      keepFocus: true,
      noScroll: true,
    });
  }
</script>

<svelte:head>
  <title>Log sources - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <PageHeader
    title="Log sources"
    description="Say what kind of logs each service sends, so that detection rules know where to look."
    appliesTo="organization"
  />

  {#if $currentOrganization}
    {#if !canManage}
      <p class="mb-4 text-sm text-muted-foreground">Only owners and admins can change log sources.</p>
    {/if}
    <Tabs.Root value={tab} onValueChange={choose}>
      <Tabs.List>
        <Tabs.Trigger value="services">Services</Tabs.Trigger>
        <Tabs.Trigger value="fields">Field names</Tabs.Trigger>
        <Tabs.Trigger value="proxies">Proxies</Tabs.Trigger>
      </Tabs.List>
      <Tabs.Content value="services" class="pt-4">
        {#if tab === 'services'}
          <ServiceMappings organizationId={$currentOrganization.id} {projects} {canManage} />
        {/if}
      </Tabs.Content>
      <Tabs.Content value="fields" class="pt-4">
        {#if tab === 'fields'}
          <FieldNames organizationId={$currentOrganization.id} {projects} {canManage} />
        {/if}
      </Tabs.Content>
      <Tabs.Content value="proxies" class="pt-4">
        {#if tab === 'proxies'}
          <ProxyAddresses organizationId={$currentOrganization.id} {canManage} />
        {/if}
      </Tabs.Content>
    </Tabs.Root>
  {/if}
</div>
