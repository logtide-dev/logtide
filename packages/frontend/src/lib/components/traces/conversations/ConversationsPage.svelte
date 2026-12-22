<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { readListState } from './list-url';
  import { page } from '$app/state';
  import { authStore } from '$lib/stores/auth';
  import { layoutStore } from '$lib/stores/layout';
  import { currentOrganization } from '$lib/stores/organization';
  import { scopeStore, resolveRange } from '$lib/stores/scope';
  import { ProjectsAPI } from '$lib/api/projects';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import PageSkeleton from '$lib/components/app/PageSkeleton.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ScopeBar from '$lib/components/app/ScopeBar.svelte';
  import RefreshControl from '$lib/components/app/RefreshControl.svelte';
  import { createAutoRefresh } from '$lib/utils/auto-refresh.svelte';
  import ConversationList from './ConversationList.svelte';
  import ConversationDetail from './ConversationDetail.svelte';
  import { conversationsListUrl } from './conversation-links';
  import { resolveScopeIds } from '$lib/utils/scope-ids';

  const maxWidthClass = layoutStore.maxWidthClass;
  const containerPadding = layoutStore.containerPadding;

  /** One route: the list, or the conversation named by `id`. Ids are free text, so they stay in the query. */
  const conversationId = $derived(page.url.searchParams.get('id') || null);

  const projectsAPI = new ProjectsAPI(() => $authStore.token);
  let projects = $state<{ id: string; name: string }[]>([]);
  let projectsLoaded = $state(false);
  let projectsError = $state<string | null>(null);
  let projectsRequest = 0;

  $effect(() => {
    const org = $currentOrganization;
    if (org) untrack(() => void loadProjects(org.id));
  });

  async function loadProjects(organizationId: string) {
    const request = ++projectsRequest;
    projectsLoaded = false;
    projectsError = null;
    try {
      const res = await projectsAPI.getProjects(organizationId);
      if (request !== projectsRequest) return;
      projects = res.projects.map((p) => ({ id: p.id, name: p.name }));
    } catch (e) {
      if (request !== projectsRequest) return;
      projects = [];
      projectsError = e instanceof Error ? e.message : 'Could not load projects';
    } finally {
      if (request === projectsRequest) projectsLoaded = true;
    }
  }

  // Empty selection = every project of the organization.
  const projectIds = $derived(resolveScopeIds($scopeStore.projectIds, projects));
  const idsKey = $derived(projectIds.join(','));
  let refreshTick = $state(0);
  // A preset resolves against now, so the range is fixed until something asks for a new one.
  const rangeKey = $derived(JSON.stringify($scopeStore.range));
  const range = $derived.by(() => {
    void refreshTick;
    void rangeKey;
    const { from, to } = resolveRange(untrack(() => $scopeStore.range));
    return { from: from.toISOString(), to: to.toISOString() };
  });
  // The list and the conversation load again when the range is resolved again.
  let childLoading = $state(false);
  let list = $state<ReturnType<typeof ConversationList>>();
  let detail = $state<ReturnType<typeof ConversationDetail>>();
  const autoRefresh = createAutoRefresh({
    key: 'conversations',
    onRefresh: async (reason) => {
      // A tick never searches again, nor undoes what was loaded by hand.
      if (reason === 'auto' && (conversationId ? detail?.keepsTurns() : readListState(page.url).q !== '')) return;
      refreshTick += 1;
      await tick();
      await (conversationId ? detail : list)?.pending();
    },
  });
  const ready = $derived(projectsLoaded && projectIds.length > 0 && !projectsError);
</script>

<svelte:head>
  <title>{conversationId ? 'Conversation' : 'Conversations'} - Traces - LogTide</title>
</svelte:head>

<div class="container mx-auto {$containerPadding} {$maxWidthClass}">
  <PageHeader
    title={conversationId ? 'Conversation' : 'Conversations'}
    description={conversationId
      ? 'Every turn, with what was asked, what was answered and what it took'
      : 'The chats of your AI assistants, turn by turn'}
    breadcrumbs={conversationId
      ? [{ label: 'Conversations', href: conversationsListUrl(page.url) }, { label: conversationId }]
      : undefined}
  >
    {#snippet actions()}
      <ScopeBar mode="multi" {projects} />
      <RefreshControl refresh={autoRefresh} busy={childLoading} disabled={!ready} />
    {/snippet}
  </PageHeader>

  {#if projectsError}
    <EmptyState variant="error" title="Could not load projects" description={projectsError} />
  {:else if projectsLoaded && projects.length === 0}
    <EmptyState variant="setup" title="No projects yet" description="Create a project and send it the traces of your assistant." />
  {:else if !projectsLoaded}
    <PageSkeleton label="Loading conversations" rows={6} rowClass="h-24" />
  {:else if projectIds.length > 0}
    {#if conversationId}
      {#key `${idsKey} ${conversationId}`}
        <ConversationDetail bind:this={detail} {projectIds} {projects} {conversationId} {range} onRefresh={() => void autoRefresh.refreshNow()} bind:loading={childLoading} />
      {/key}
    {:else}
      <ConversationList bind:this={list} {projectIds} {projects} {range} onRefresh={() => void autoRefresh.refreshNow()} bind:loading={childLoading} />
    {/if}
  {/if}
</div>
