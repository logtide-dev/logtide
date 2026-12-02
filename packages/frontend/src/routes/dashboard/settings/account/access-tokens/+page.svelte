<script lang="ts">
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import SettingsSection from '$lib/components/app/SettingsSection.svelte';
  import AccessTokenManager from '$lib/components/access-tokens/AccessTokenManager.svelte';
</script>

<svelte:head>
  <title>Personal access tokens - LogTide</title>
</svelte:head>

<div class="space-y-6">
  <PageHeader
    title="Personal access tokens"
    appliesTo="you"
    description="Tokens that let AI agents read, and optionally change, your data through the MCP endpoint."
  />

  <SettingsSection
    title="Personal tokens"
    description="Read-only. A personal token can reach any project you can access, across your organizations."
  >
    <AccessTokenManager mode="personal" />
  </SettingsSection>
</div>
