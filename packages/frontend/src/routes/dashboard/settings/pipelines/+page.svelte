<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { goto } from '$app/navigation';
  import { authStore } from '$lib/stores/auth';
  import { organizationStore } from '$lib/stores/organization';
  import { toastStore } from '$lib/stores/toast';
  import { pipelineStore } from '$lib/stores/log-pipeline';
  import type { Pipeline } from '$lib/api/log-pipeline';
  import { projectsAPI } from '$lib/api/projects';
  import Button from '$lib/components/ui/button/button.svelte';
  import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '$lib/components/ui/card';
  import { Badge } from '$lib/components/ui/badge';
  import { Switch } from '$lib/components/ui/switch';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import ReadOnlyNotice from '$lib/components/settings/ReadOnlyNotice.svelte';
  import PageSkeleton from '$lib/components/app/PageSkeleton.svelte';
  import LoadError from '$lib/components/pipelines/LoadError.svelte';
  import PipelineNotes from '$lib/components/pipelines/PipelineNotes.svelte';
  import PipelineFailures from '$lib/components/pipelines/PipelineFailures.svelte';
  import Plus from '@lucide/svelte/icons/plus';
  import Pencil from '@lucide/svelte/icons/pencil';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import GitBranch from '@lucide/svelte/icons/git-branch';

  let token: string | null = null;
  let organizationId = $state<string | null>(null);
  let role = $state<string | null>(null);
  let canEdit = $derived(role === 'owner' || role === 'admin');
  let deleteTarget = $state<Pipeline | null>(null);
  let deleteDialogOpen = $state(false);
  let projectNames = $state<Record<string, string>>({});
  let projectsFailed = $state(false);

  async function loadProjects(orgId: string) {
    projectsFailed = false;
    try {
      const res = await projectsAPI.getProjects(orgId);
      projectNames = Object.fromEntries(res.projects.map((p) => [p.id, p.name]));
    } catch {
      projectNames = {};
      projectsFailed = true;
    }
  }

  authStore.subscribe((s) => {
    token = s.token;
  });

  organizationStore.subscribe((s) => {
    organizationId = s.currentOrganization?.id ?? null;
    role = s.currentOrganization?.role ?? null;
  });

  $effect(() => {
    if (!token) {
      goto('/login');
      return;
    }
    if (organizationId) {
      pipelineStore.load(organizationId);
      loadProjects(organizationId);
    }
  });

  function openDeleteDialog(pipeline: Pipeline) {
    deleteTarget = pipeline;
    deleteDialogOpen = true;
  }

  async function handleDelete() {
    if (!deleteTarget || !organizationId) return;
    try {
      await pipelineStore.delete(deleteTarget.id, organizationId);
      toastStore.success('Pipeline deleted');
      deleteTarget = null;
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not delete pipeline');
      throw e;
    }
  }

  async function handleToggle(pipeline: Pipeline) {
    if (!organizationId) return;
    try {
      await pipelineStore.toggleEnabled(pipeline, organizationId);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not update pipeline');
    }
  }
</script>

<svelte:head>
  <title>Pipelines - LogTide</title>
</svelte:head>

<!-- No "applies to": the list holds organization pipelines and project ones, and each row says which. -->
<PageHeader
  title="Pipelines"
  description="Parse and enrich log messages with steps you define."
/>

<div class="space-y-6">
  {#if !canEdit}
    <ReadOnlyNotice what="log pipelines" />
  {/if}

  <PipelineNotes />

  {#if $pipelineStore.unreadableLogs24h > 0}
    {@const count = $pipelineStore.unreadableLogs24h}
    <p class="text-sm text-warning-text">
      Pipelines could not be read for {count} {count === 1 ? 'log' : 'logs'} in the last 24 hours
    </p>
  {/if}

  {#if projectsFailed && organizationId}
    <LoadError message="Could not load projects." onRetry={() => loadProjects(organizationId!)} />
  {/if}

  <Card>
    <CardHeader>
      <div class="flex flex-col items-start gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <CardTitle class="flex items-center gap-2">
            <GitBranch class="w-4 h-4 shrink-0" />
            Log parsing pipelines
          </CardTitle>
          <CardDescription>
            Steps run in order on every log that matches the pipeline.
          </CardDescription>
        </div>
        {#if canEdit}
          <Button {@attach shortcutKey(PAGE_KEYS.create, 'New pipeline')} onclick={() => goto('/dashboard/settings/pipelines/new')} class="gap-2">
            <Plus class="w-4 h-4" />
            New pipeline
          </Button>
        {/if}
      </div>
    </CardHeader>
    <CardContent>
      {#if $pipelineStore.loading}
        <PageSkeleton label="Loading pipelines..." rows={3} rowClass="h-44 sm:h-28" />
      {:else if $pipelineStore.error}
        <div class="py-4">
          <LoadError message={$pipelineStore.error} onRetry={() => pipelineStore.load(organizationId!)} />
        </div>
      {:else if $pipelineStore.pipelines.length === 0}
        <div class="flex flex-col items-center justify-center py-16 text-center gap-4">
          <GitBranch class="w-10 h-10 text-muted-foreground/50" />
          <div>
            <p class="font-medium">No pipelines yet</p>
            <p class="text-sm text-muted-foreground mt-1">
              {canEdit
                ? 'Create your first pipeline to start parsing and enriching logs'
                : 'An organization owner or admin can create pipelines.'}
            </p>
          </div>
          {#if canEdit}
            <Button {@attach shortcutKey(PAGE_KEYS.create, 'New pipeline')} onclick={() => goto('/dashboard/settings/pipelines/new')} class="gap-2">
              <Plus class="w-4 h-4" />
              Create your first pipeline
            </Button>
          {/if}
        </div>
      {:else}
        <div class="space-y-3">
          {#each $pipelineStore.pipelines as pipeline (pipeline.id)}
            <div class="flex flex-col gap-3 p-4 border rounded-lg sm:flex-row sm:items-center sm:justify-between sm:gap-4">
              <div class="flex-1 min-w-0">
                <div class="flex items-center gap-2 flex-wrap">
                  <span class="min-w-0 break-words font-medium sm:truncate">{pipeline.name}</span>
                  {#if pipeline.projectId}
                    <Badge variant="secondary" class="text-xs" data-testid="pipeline-scope">
                      {projectNames[pipeline.projectId] ?? 'Project'}
                    </Badge>
                  {:else}
                    <Badge variant="outline" class="text-xs" data-testid="pipeline-scope">Organization-wide</Badge>
                  {/if}
                  <Badge variant={pipeline.enabled ? 'default' : 'secondary'} class="text-xs">
                    {pipeline.enabled ? 'Enabled' : 'Disabled'}
                  </Badge>
                </div>
                {#if pipeline.description}
                  <p class="text-sm text-muted-foreground mt-1 break-words max-sm:line-clamp-3 sm:truncate">{pipeline.description}</p>
                {/if}
                <p class="text-xs text-muted-foreground mt-1">
                  {pipeline.steps.length} step{pipeline.steps.length !== 1 ? 's' : ''}
                </p>
                <PipelineFailures failures={pipeline.failures24h} />
              </div>
              <div class="flex items-center justify-end gap-3 flex-shrink-0">
                <Switch
                  checked={pipeline.enabled}
                  disabled={!canEdit}
                  aria-label={`Enable ${pipeline.name}`}
                  onCheckedChange={() => handleToggle(pipeline)}
                />
                {#if !canEdit}
                  <Button
                    variant="ghost"
                    size="sm"
                    onclick={() => goto(`/dashboard/settings/pipelines/${pipeline.id}`)}
                    aria-label={`View ${pipeline.name}`}
                  >
                    View
                  </Button>
                {/if}
                {#if canEdit}
                  <Button
                    variant="ghost"
                    size="icon"
                    class="h-8 w-8"
                    onclick={() => goto(`/dashboard/settings/pipelines/${pipeline.id}`)}
                    title="Edit pipeline"
                    aria-label={`Edit ${pipeline.name}`}
                  >
                    <Pencil class="w-4 h-4" />
                  </Button>
                  <Button
                    variant="ghost"
                    size="icon"
                    class="h-8 w-8 text-destructive-text hover:text-destructive-text"
                    onclick={() => openDeleteDialog(pipeline)}
                    title="Delete pipeline"
                    aria-label={`Delete ${pipeline.name}`}
                  >
                    <Trash2 class="w-4 h-4" />
                  </Button>
                {/if}
              </div>
            </div>
          {/each}
        </div>
      {/if}
    </CardContent>
  </Card>
</div>

<ConfirmDialog
  bind:open={deleteDialogOpen}
  title="Delete pipeline"
  description={`Delete ${deleteTarget?.name ?? 'this pipeline'}? Logs will no longer be parsed by it. This cannot be undone.`}
  confirmLabel="Delete pipeline"
  onConfirm={handleDelete}
/>
