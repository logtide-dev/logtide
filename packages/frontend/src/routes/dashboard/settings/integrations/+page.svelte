<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { canManageMembers } from '@logtide/shared';
  import { currentOrganization } from '$lib/stores/organization';
  import { integrationsAPI, type Integration, type ProjectDestination } from '$lib/api/integrations';
  import { projectsAPI } from '$lib/api/projects';
  import { toastStore } from '$lib/stores/toast';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import SettingsSection from '$lib/components/app/SettingsSection.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import Spinner from '$lib/components/Spinner.svelte';
  import Button from '$lib/components/ui/button/button.svelte';
  import { Badge } from '$lib/components/ui/badge';
  import * as Alert from '$lib/components/ui/alert';
  import IntegrationDialog from '$lib/components/integrations/IntegrationDialog.svelte';
  import DestinationRow from '$lib/components/integrations/DestinationRow.svelte';
  import { PROVIDERS } from '$lib/components/integrations/providers';

  let organizationId = $derived($currentOrganization?.id);
  let canManage = $derived($currentOrganization ? canManageMembers($currentOrganization.role) : false);

  let integrations = $state<Integration[]>([]);
  let destinations = $state<ProjectDestination[]>([]);
  let projects = $state<{ id: string; name: string }[]>([]);
  let encryptionAvailable = $state(true);
  let loading = $state(true);
  let loadError = $state('');
  let dialogOpen = $state(false);
  let reconnecting = $state<Integration | null>(null);
  let toRemove = $state<Integration | null>(null);
  let loadedFor = '';

  async function load(orgId: string) {
    loadError = '';
    try {
      const [list, projectList] = await Promise.all([integrationsAPI.list(orgId), projectsAPI.getProjects(orgId)]);
      if (orgId !== organizationId) return;
      integrations = list.integrations;
      destinations = list.destinations;
      encryptionAvailable = list.encryptionAvailable;
      projects = projectList.projects;
    } catch (err) {
      loadError = err instanceof Error ? err.message : 'Could not load integrations';
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    if (organizationId && canManage && organizationId !== loadedFor) {
      loadedFor = organizationId;
      loading = true;
      integrations = [];
      void load(organizationId);
    }
  });

  const reload = () => organizationId && load(organizationId);

  function connect(integration: Integration | null) {
    reconnecting = integration;
    dialogOpen = true;
  }

  async function remove() {
    if (!toRemove || !organizationId) return;
    try {
      await integrationsAPI.remove(organizationId, toRemove.id);
      toastStore.success('Integration removed');
      await reload();
    } catch (err) {
      toastStore.error(err instanceof Error ? err.message : 'Could not remove the integration');
    } finally {
      toRemove = null;
    }
  }
</script>

<svelte:head>
  <title>Integrations - LogTide</title>
</svelte:head>

<div class="space-y-6">
  <PageHeader
    title="Integrations"
    appliesTo="organization"
    description="Connect an issue tracker to create issues from error groups."
  />

  {#if !$currentOrganization}
    <div class="flex justify-center py-12"><Spinner size="md" /></div>
  {:else if !canManage}
    <EmptyState
      variant="error"
      title="Only organization owners and admins can manage integrations"
      description="Ask an owner or admin of this organization to connect a tracker."
    />
  {:else if loading}
    <div class="flex justify-center py-12"><Spinner size="md" /></div>
  {:else if loadError}
    <div class="text-sm text-destructive-text bg-destructive/10 p-3 rounded-md" role="alert">{loadError}</div>
  {:else}
    {#if !encryptionAvailable}
      <Alert.Root variant="destructive">
        <Alert.Title>No encryption key</Alert.Title>
        <Alert.Description>
          Connecting a tracker needs LOGTIDE_ENCRYPTION_KEY. Set it to 32 random bytes in base64 (for example from
          "openssl rand -base64 32") on the backend and the worker, then restart them.
        </Alert.Description>
      </Alert.Root>
    {/if}

    <SettingsSection title="Connected trackers" description="Tokens are stored encrypted and never shown again.">
      <div class="space-y-3">
        {#if integrations.length === 0}
          <p class="text-sm text-muted-foreground">No tracker connected yet.</p>
        {:else}
          <ul class="divide-y divide-border">
            {#each integrations as integration (integration.id)}
              <li class="flex flex-wrap items-center justify-between gap-2 py-3">
                <div class="min-w-0">
                  <p class="flex items-center gap-2 font-medium">
                    {integration.name}
                    {#if integration.status === 'reconnect'}<Badge variant="destructive">Reconnect</Badge>{/if}
                  </p>
                  <p class="text-sm text-muted-foreground">
                    {PROVIDERS[integration.provider]?.label}, {integration.account}{integration.site ? `, ${integration.site}` : ''}
                  </p>
                </div>
                <div class="flex gap-2">
                  <Button variant="outline" size="sm" aria-label="New token for {integration.name}" onclick={() => connect(integration)}>
                    New token
                  </Button>
                  <Button variant="ghost" size="sm" aria-label="Remove {integration.name}" onclick={() => (toRemove = integration)}>
                    Remove
                  </Button>
                </div>
              </li>
            {/each}
          </ul>
        {/if}
        <Button {@attach shortcutKey(PAGE_KEYS.create, 'Connect a tracker')} onclick={() => connect(null)} disabled={!encryptionAvailable}>Connect a tracker</Button>
      </div>
    </SettingsSection>

    {#if integrations.length > 0}
      <SettingsSection title="Where issues go" description="One destination for each LogTide project.">
        <div class="divide-y divide-border">
          {#each projects as project (project.id)}
            <DestinationRow
              organizationId={$currentOrganization.id}
              {project}
              {integrations}
              destination={destinations.find((d) => d.projectId === project.id)}
              onSaved={reload}
            />
          {:else}
            <p class="text-sm text-muted-foreground">No projects yet.</p>
          {/each}
        </div>
      </SettingsSection>
    {/if}
  {/if}
</div>

{#if organizationId}
  <IntegrationDialog bind:open={dialogOpen} {organizationId} integration={reconnecting} onSaved={reload} />
{/if}

<ConfirmDialog
  bind:open={() => toRemove !== null, (v) => { if (!v) toRemove = null; }}
  title="Remove integration"
  description="Remove {toRemove?.name ?? 'this integration'}? Project destinations that use it are removed. Issues already linked stay linked."
  confirmLabel="Remove"
  onConfirm={remove}
/>
