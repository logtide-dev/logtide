<script lang="ts">
  import { untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { authStore } from '$lib/stores/auth';
  import { organizationStore } from '$lib/stores/organization';
  import { instanceUpgradeEnabled } from '$lib/utils/upgrade-availability';
  import { describeApiError } from '$lib/utils/capability-error';
  import { viewerCanManageOrg } from '$lib/utils/viewer-role';
  import { toastStore } from '$lib/stores/toast';
  import { pipelineStore } from '$lib/stores/log-pipeline';
  import { guardUnsavedChanges } from '$lib/utils/unsaved-changes';
  import UnsavedChangesDialog from '$lib/components/app/UnsavedChangesDialog.svelte';
  import LoadError from '$lib/components/pipelines/LoadError.svelte';
  import PipelineNotes from '$lib/components/pipelines/PipelineNotes.svelte';
  import type { PipelineStep } from '$lib/api/log-pipeline';
  import { logPipelineAPI } from '$lib/api/log-pipeline';
  import { projectsAPI } from '$lib/api/projects';
  import type { Project } from '@logtide/shared';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import ReadOnlyNotice from '$lib/components/settings/ReadOnlyNotice.svelte';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import Textarea from '$lib/components/ui/textarea/textarea.svelte';
  import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '$lib/components/ui/card';
  import { Switch } from '$lib/components/ui/switch';
  import { SelectField } from '$lib/components/ui/select';
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import StepBuilder from '$lib/components/pipelines/StepBuilder.svelte';
  import PipelinePreview from '$lib/components/pipelines/PipelinePreview.svelte';
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import Upload from '@lucide/svelte/icons/upload';

  let token: string | null = null;
  let organizationId = $state<string | null>(null);
  /** The organization of the draft. It only follows the switcher while there is nothing to lose. */
  let pageOrgId = $state<string | null>(null);
  let currentRole: string | null = null;
  let role = $state<string | null>(null);
  let canEdit = $derived(role === 'owner' || role === 'admin');
  let projects = $state<Project[]>([]);
  let projectId = $state<string | null>(null);

  let name = $state('');
  let description = $state('');
  let enabled = $state(true);
  let steps = $state<PipelineStep[]>([]);
  let saving = $state(false);
  let saveError = $state<string | null>(null);
  let projectsFailed = $state(false);

  // One pipeline per scope: the ones taken cannot be chosen again.
  const byProject = $derived(new Map($pipelineStore.pipelines.map((p) => [p.projectId, p])));
  const orgWide = $derived(byProject.get(null));
  const taken = $derived(projects.filter((p) => byProject.has(p.id)));
  const scopeTaken = $derived(byProject.has(projectId));

  // Set once the draft is saved, so leaving does not ask.
  let leaving = false;
  let pendingLeave = $state<(() => void) | null>(null);
  const dirty = $derived(!!(name || description || steps.length > 0 || !enabled || projectId));
  guardUnsavedChanges(
    () => dirty && !leaving,
    (proceed) => (pendingLeave = proceed)
  );

  let importDialogOpen = $state(false);
  let importYaml = $state('');
  let importing = $state(false);
  let importError = $state<string | null>(null);

  authStore.subscribe((s) => {
    token = s.token;
  });

  organizationStore.subscribe((s) => {
    organizationId = s.currentOrganization?.id ?? null;
    currentRole = s.currentOrganization?.role ?? null;
    if (!pageOrgId || organizationId === pageOrgId) role = currentRole;
  });

  $effect(() => {
    if (!token) { goto('/login'); return; }
    const current = organizationId;
    if (!current) return;
    untrack(() => {
      if (pageOrgId && current !== pageOrgId && dirty && !leaving) {
        // Asks first. Staying keeps the page on the organization of the draft.
        goto('/dashboard/settings/pipelines');
        return;
      }
      pageOrgId = current;
      role = currentRole;
      loadProjects(current);
      pipelineStore.load(current);
    });
  });

  async function loadProjects(orgId: string) {
    projectsFailed = false;
    try {
      projects = (await projectsAPI.getProjects(orgId)).projects;
    } catch {
      projects = [];
      projectsFailed = true;
    }
  }

  async function handleCreate() {
    if (!pageOrgId) return;
    if (!name.trim()) {
      toastStore.error('Enter a pipeline name');
      return;
    }
    saving = true;
    saveError = null;
    try {
      const created = await pipelineStore.create(pageOrgId, {
        name: name.trim(),
        description: description.trim() || undefined,
        steps,
        enabled,
        projectId: projectId ?? undefined,
      });
      toastStore.success('Pipeline created');
      leaving = true;
      goto(`/dashboard/settings/pipelines/${created.id}`);
    } catch (e) {
      saveError = describeApiError(e, viewerCanManageOrg(), instanceUpgradeEnabled(), 'Could not create pipeline');
      toastStore.error(saveError);
    } finally {
      saving = false;
    }
  }

  async function handleImport() {
    if (!pageOrgId || !importYaml.trim()) return;
    importing = true;
    importError = null;
    try {
      await logPipelineAPI.importYaml(pageOrgId, projectId, importYaml);
      toastStore.success('Pipeline imported');
      importDialogOpen = false;
      leaving = true;
      goto('/dashboard/settings/pipelines');
    } catch (e) {
      // In the dialog, beside the text to correct.
      importError = describeApiError(e, viewerCanManageOrg(), instanceUpgradeEnabled(), 'Could not import pipeline');
    } finally {
      importing = false;
    }
  }
</script>

<svelte:head>
  <title>New pipeline - LogTide</title>
</svelte:head>

<div class="space-y-6">
  <PageHeader
    title="New pipeline"
    appliesTo={projectId ? 'project' : 'organization'}
    description="Define parsing and enrichment steps for your logs."
    breadcrumbs={[
      { label: 'Pipelines', href: '/dashboard/settings/pipelines' },
      { label: 'New pipeline' },
    ]}
  >
    {#snippet actions()}
      <Button
        variant="ghost"
        size="icon"
        aria-label="Back to pipelines"
        onclick={() => goto('/dashboard/settings/pipelines')}
      >
        <ArrowLeft class="w-4 h-4" />
      </Button>
      {#if canEdit}
        <Button variant="outline" class="gap-2" onclick={() => {
          importError = null;
          importDialogOpen = true;
        }}>
          <Upload class="w-4 h-4" />
          Import pipeline from YAML
        </Button>
      {/if}
    {/snippet}
  </PageHeader>

  {#if !canEdit}
    <ReadOnlyNotice what="log pipelines" />
  {/if}

  <PipelineNotes />

  <!-- Basic Info -->
  <Card>
    <CardHeader>
      <CardTitle>Basic info</CardTitle>
    </CardHeader>
    <CardContent class="space-y-4">
      <div class="space-y-2">
        <Label for="pipeline-name">Name *</Label>
        <Input
          id="pipeline-name"
          type="text"
          placeholder="nginx-access-logs"
          bind:value={name}
          disabled={saving || !canEdit}
        />
      </div>
      <div class="space-y-2">
        <Label for="pipeline-desc">Description</Label>
        <Textarea
          id="pipeline-desc"
          placeholder="Parse nginx access log format and enrich with GeoIP data"
          bind:value={description}
          disabled={saving || !canEdit}
          rows={2}
        />
      </div>
      <div class="space-y-2">
        <Label for="pipeline-project">Applies to</Label>
        <SelectField
          id="pipeline-project"
          class="w-full"
          value={projectId ?? ''}
          onValueChange={(v) => { projectId = v || null; }}
          options={[
            { value: '', label: 'Organization-wide (projects without their own pipeline)', disabled: !!orgWide },
            ...projects.map((p) => ({ value: p.id, label: p.name, disabled: byProject.has(p.id) })),
          ]}
          disabled={saving || !canEdit}
        />
        {#if orgWide || taken.length > 0}
          <p class="text-xs text-muted-foreground">
            Already have a pipeline:
            {#if orgWide}
              <a class="underline" href="/dashboard/settings/pipelines/{orgWide.id}">Organization-wide</a>
            {/if}
            {#each taken as p (p.id)}
              <a class="ml-2 underline" href="/dashboard/settings/pipelines/{byProject.get(p.id)!.id}">{p.name}</a>
            {/each}
          </p>
        {/if}
        {#if scopeTaken}
          <p class="text-xs text-warning-text">Choose a project without a pipeline to create this one.</p>
        {/if}
        {#if projectsFailed && pageOrgId}
          <LoadError message="Could not load projects." onRetry={() => loadProjects(pageOrgId!)} />
        {/if}
        {#if $pipelineStore.error && pageOrgId}
          <LoadError message={$pipelineStore.error} onRetry={() => pipelineStore.load(pageOrgId!)} />
        {/if}
      </div>
      <div class="flex items-center gap-3">
        <Switch bind:checked={enabled} disabled={saving || !canEdit} aria-label="Enabled" />
        <span class="text-sm">{enabled ? 'Enabled' : 'Disabled'}</span>
      </div>
    </CardContent>
  </Card>

  <!-- Steps -->
  <Card>
    <CardHeader>
      <CardTitle>Pipeline steps</CardTitle>
      <CardDescription>
        Steps are executed in order. Each step can parse or enrich log data.
      </CardDescription>
    </CardHeader>
    <CardContent>
      <StepBuilder {steps} readonly={!canEdit} onChange={(s) => { steps = s; }} />
    </CardContent>
  </Card>

  <!-- Preview -->
  {#if pageOrgId}
    <PipelinePreview organizationId={pageOrgId} {steps} {projectId} />
  {/if}

  {#if saveError}
    <p class="text-right text-sm text-destructive-text" role="alert">{saveError}</p>
  {/if}

  <!-- Actions -->
  <div class="flex items-center justify-end gap-3">
    <Button
      variant="outline"
      onclick={() => goto('/dashboard/settings/pipelines')}
      disabled={saving}
    >
      Cancel
    </Button>
    <Button onclick={handleCreate} disabled={saving || !name.trim() || !canEdit || scopeTaken}>
      {saving ? 'Creating...' : 'Create pipeline'}
    </Button>
  </div>
</div>

<UnsavedChangesDialog bind:pending={pendingLeave} />

<!-- Import YAML Dialog -->
<Dialog bind:open={importDialogOpen}>
  <DialogContent class="max-w-lg">
    <DialogHeader>
      <DialogTitle>Import pipeline from YAML</DialogTitle>
      <DialogDescription>
        Paste your pipeline YAML definition below to import it. It is imported for {projectId ? 'the selected project' : 'the whole organization'}.
        If a pipeline already exists for that scope, it is replaced. Nothing is replaced when the import fails.
      </DialogDescription>
    </DialogHeader>
    <div class="space-y-3">
      <Textarea
        placeholder="name: my-pipeline&#10;steps:&#10;  - type: parser&#10;    parser: nginx"
        bind:value={importYaml}
        rows={12}
        class="font-mono text-sm"
        disabled={importing}
      />
      {#if importError}
        <p class="text-sm text-destructive-text" role="alert">{importError}</p>
      {/if}
    </div>
    <DialogFooter>
      <Button
        variant="outline"
        onclick={() => { importDialogOpen = false; importYaml = ''; }}
        disabled={importing}
      >
        Cancel
      </Button>
      <Button onclick={handleImport} disabled={importing || !importYaml.trim()} class="gap-2">
        <Upload class="w-4 h-4" />
        {importing ? 'Importing...' : 'Import'}
      </Button>
    </DialogFooter>
  </DialogContent>
</Dialog>
