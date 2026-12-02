<script lang="ts">
  import { canManageMembers } from '@logtide/shared';
  import { currentOrganization } from '$lib/stores/organization';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import SettingsSection from '$lib/components/app/SettingsSection.svelte';
  import Spinner from '$lib/components/Spinner.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import AccessTokenManager from '$lib/components/access-tokens/AccessTokenManager.svelte';

  let canManage = $derived($currentOrganization ? canManageMembers($currentOrganization.role) : false);
</script>

<svelte:head>
  <title>Access tokens - LogTide</title>
</svelte:head>

<div class="space-y-6">
  <PageHeader
    title="Access tokens"
    appliesTo="organization"
    description="Tokens that let AI agents read, and optionally change, this organization's data through the MCP endpoint."
  />

  {#if !$currentOrganization}
    <div class="flex justify-center py-12" data-testid="access-tokens-loading">
      <Spinner size="md" />
    </div>
  {:else if !canManage}
    <EmptyState
      variant="error"
      title="Only organization owners and admins can manage access tokens"
      description="Ask an owner or admin of this organization if you need one."
    />
  {:else}
    <SettingsSection
      title="Organization tokens"
      description="Read-only. Each token only sees the projects and data kinds you choose."
    >
      {#key $currentOrganization.id}
        <AccessTokenManager mode="organization" organizationId={$currentOrganization.id} />
      {/key}
    </SettingsSection>
  {/if}
</div>
