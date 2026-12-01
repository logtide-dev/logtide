<script lang="ts">
  import { onMount } from 'svelte';
  import {
    ACCESS_TOKEN_SCOPES,
    type AccessTokenDto,
    type AccessTokenScope,
  } from '@logtide/shared';
  import { accessTokensAPI } from '$lib/api/access-tokens';
  import { projectsAPI } from '$lib/api/projects';
  import { organizationsAPI } from '$lib/api/organizations';
  import { toastStore } from '$lib/stores/toast';
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { SelectField } from '$lib/components/ui/select';
  import * as Alert from '$lib/components/ui/alert';
  import Spinner from '$lib/components/Spinner.svelte';
  import CopyButton from '$lib/components/app/CopyButton.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Badge } from '$lib/components/ui/badge';
  import { formatDateShort } from '$lib/utils/datetime';
  import type { DataTableColumn } from '$lib/components/app/data-table';
  import McpConfigSnippet from './McpConfigSnippet.svelte';
  import Plus from '@lucide/svelte/icons/plus';
  import Trash2 from '@lucide/svelte/icons/trash-2';

  interface Props {
    mode: 'organization' | 'personal';
    /** Required in organization mode. */
    organizationId?: string;
  }

  let { mode, organizationId }: Props = $props();

  type ProjectGroup = { id: string; name: string; projects: { id: string; name: string }[] };

  const SCOPE_LABELS: Record<AccessTokenScope, string> = {
    logs: 'Logs',
    traces: 'Traces',
    alerts: 'Alerts',
  };

  const EXPIRY_OPTIONS = [
    { value: 'never', label: 'Never' },
    { value: '30', label: '30 days' },
    { value: '90', label: '90 days' },
    { value: '365', label: '1 year' },
  ];

  let tokens = $state<AccessTokenDto[]>([]);
  let loading = $state(true);
  let loadError = $state('');

  let dialogOpen = $state(false);
  let name = $state('');
  let scopes = $state<AccessTokenScope[]>(['logs', 'traces']);
  let allProjects = $state(true);
  let selectedProjectIds = $state<string[]>([]);
  let expiry = $state('never');
  let search = $state('');
  let submitting = $state(false);
  let error = $state('');
  let createdToken = $state<string | null>(null);

  let groups = $state<ProjectGroup[]>([]);
  let projectsLoading = $state(false);
  let projectsError = $state('');
  let projectsLoaded = false;

  let tokenToRevoke = $state<AccessTokenDto | null>(null);

  const canSubmit = $derived(
    name.trim().length > 0 &&
      scopes.length > 0 &&
      (allProjects || selectedProjectIds.length > 0) &&
      !submitting,
  );

  const visibleGroups = $derived.by(() => {
    const q = search.trim().toLowerCase();
    return groups
      .map((g) => ({
        ...g,
        projects: q ? g.projects.filter((p) => p.name.toLowerCase().includes(q)) : g.projects,
      }))
      .filter((g) => g.projects.length > 0);
  });

  async function loadTokens() {
    loading = true;
    loadError = '';
    try {
      const res =
        mode === 'organization'
          ? await accessTokensAPI.listForOrg(organizationId ?? '')
          : await accessTokensAPI.listPersonal();
      tokens = res.tokens;
    } catch {
      loadError = 'Could not load access tokens';
    } finally {
      loading = false;
    }
  }

  async function loadProjects() {
    if (projectsLoaded) return;
    projectsLoading = true;
    projectsError = '';
    try {
      if (mode === 'organization') {
        const { projects } = await projectsAPI.getProjects(organizationId ?? '');
        groups = [{ id: organizationId ?? '', name: '', projects }];
      } else {
        const { organizations } = await organizationsAPI.getOrganizations();
        groups = await Promise.all(
          organizations.map(async (org) => ({
            id: org.id,
            name: org.name,
            projects: (await projectsAPI.getProjects(org.id)).projects,
          })),
        );
      }
      projectsLoaded = true;
    } catch {
      projectsError = 'Could not load projects';
    } finally {
      projectsLoading = false;
    }
  }

  onMount(loadTokens);

  function resetForm() {
    name = '';
    scopes = ['logs', 'traces'];
    allProjects = true;
    selectedProjectIds = [];
    expiry = 'never';
    search = '';
    error = '';
    createdToken = null;
  }

  function openDialog() {
    resetForm();
    dialogOpen = true;
  }

  function closeDialog() {
    dialogOpen = false;
    resetForm();
  }

  $effect(() => {
    if (!dialogOpen) resetForm();
  });

  $effect(() => {
    if (dialogOpen && !allProjects) loadProjects();
  });

  function toggleScope(scope: AccessTokenScope, checked: boolean) {
    scopes = checked
      ? ACCESS_TOKEN_SCOPES.filter((s) => s === scope || scopes.includes(s))
      : scopes.filter((s) => s !== scope);
  }

  function toggleProject(id: string, checked: boolean) {
    selectedProjectIds = checked
      ? [...selectedProjectIds, id]
      : selectedProjectIds.filter((p) => p !== id);
  }

  function expiresAt(): string | null {
    if (expiry === 'never') return null;
    return new Date(Date.now() + Number(expiry) * 86_400_000).toISOString();
  }

  async function handleSubmit(e: Event) {
    e.preventDefault();
    if (!canSubmit) return;
    error = '';
    submitting = true;
    const body = {
      name: name.trim(),
      scopes,
      allProjects,
      projectIds: allProjects ? [] : selectedProjectIds,
      expiresAt: expiresAt(),
    };
    try {
      const res =
        mode === 'organization'
          ? await accessTokensAPI.createForOrg(organizationId ?? '', body)
          : await accessTokensAPI.createPersonal(body);
      createdToken = res.token;
      toastStore.success('Access token created');
      await loadTokens();
    } catch (err) {
      // A capability limit (access_tokens.max) arrives with its own message and
      // stays on screen so the user can act on it.
      error = err instanceof Error ? err.message : 'Could not create the access token. Try again.';
    } finally {
      submitting = false;
    }
  }

  async function handleRevoke() {
    const target = tokenToRevoke;
    if (!target) return;
    try {
      if (mode === 'organization') {
        await accessTokensAPI.revokeForOrg(organizationId ?? '', target.id);
      } else {
        await accessTokensAPI.revokePersonal(target.id);
      }
      toastStore.success('Access token revoked');
      await loadTokens();
    } catch (err) {
      toastStore.error(err instanceof Error ? err.message : 'Could not revoke the access token');
    } finally {
      tokenToRevoke = null;
    }
  }

  const asCell = <T,>(snippet: unknown) => snippet as DataTableColumn<T>['cell'];

  const columns = $derived<DataTableColumn<AccessTokenDto>[]>([
    { key: 'name', header: 'Name', cell: asCell<AccessTokenDto>(nameCell) },
    { key: 'token', header: 'Token', cell: asCell<AccessTokenDto>(tokenCell) },
    ...(mode === 'organization'
      ? [{ key: 'createdBy', header: 'Created by', cell: asCell<AccessTokenDto>(createdByCell) }]
      : []),
    { key: 'scopes', header: 'Data kinds', cell: asCell<AccessTokenDto>(scopesCell) },
    { key: 'projects', header: 'Projects', cell: asCell<AccessTokenDto>(projectsCell) },
    { key: 'lastUsed', header: 'Last used', cell: asCell<AccessTokenDto>(lastUsedCell) },
    { key: 'expires', header: 'Expires', cell: asCell<AccessTokenDto>(expiresCell) },
    { key: 'actions', header: 'Actions', class: 'text-right', cell: asCell<AccessTokenDto>(actionsCell) },
  ]);
</script>

{#snippet nameCell(t: AccessTokenDto)}
  <span class="font-medium">{t.name}</span>
{/snippet}

{#snippet tokenCell(t: AccessTokenDto)}
  <code class="font-mono text-xs">{t.tokenPrefix}...</code>
{/snippet}

{#snippet createdByCell(t: AccessTokenDto)}
  <span class="text-sm text-muted-foreground">{t.createdBy ? t.createdBy.name : 'Former member'}</span>
{/snippet}

{#snippet scopesCell(t: AccessTokenDto)}
  <span class="text-sm">{t.scopes.map((s) => SCOPE_LABELS[s]).join(', ')}</span>
{/snippet}

{#snippet projectsCell(t: AccessTokenDto)}
  <span class="text-sm text-muted-foreground">
    {#if t.allProjects}
      All projects
    {:else}
      <span class="cursor-help" title={t.projects.map((p) => p.name).join(', ')}>
        {t.projects.length} {t.projects.length === 1 ? 'project' : 'projects'}
      </span>
    {/if}
  </span>
{/snippet}

{#snippet lastUsedCell(t: AccessTokenDto)}
  <span class="text-sm text-muted-foreground">
    {#if t.lastUsedAt}<Timestamp value={t.lastUsedAt} precision="minute" />{:else}Never{/if}
  </span>
{/snippet}

{#snippet expiresCell(t: AccessTokenDto)}
  <span class="flex items-center gap-2 whitespace-nowrap text-sm text-muted-foreground">
    {#if t.expiresAt}
      <time datetime={t.expiresAt}>{formatDateShort(t.expiresAt)}</time>
      {#if new Date(t.expiresAt).getTime() <= Date.now()}<Badge variant="outline">Expired</Badge>{/if}
    {:else}Never{/if}
  </span>
{/snippet}

{#snippet actionsCell(t: AccessTokenDto)}
  <Button
    variant="ghost"
    size="sm"
    aria-label="Revoke access token {t.name}"
    onclick={() => (tokenToRevoke = t)}
    class="gap-2 text-destructive-text hover:text-destructive-text"
  >
    <Trash2 class="h-4 w-4" aria-hidden="true" />
    Revoke
  </Button>
{/snippet}

<div class="space-y-4">
  <div class="flex justify-end">
    <Button onclick={openDialog} class="gap-2">
      <Plus class="h-4 w-4" aria-hidden="true" />
      Create access token
    </Button>
  </div>

  {#if loadError}
    <div class="text-sm text-destructive bg-destructive/10 p-3 rounded-md" role="alert">{loadError}</div>
  {:else}
    <DataTable {columns} rows={tokens} rowKey={(t: AccessTokenDto) => t.id} {loading}>
      {#snippet empty()}
        <div class="space-y-1 py-4">
          <p>No access tokens yet</p>
          <p class="text-sm">Create a token to let an AI agent read your logs, traces and alerts</p>
        </div>
      {/snippet}
    </DataTable>
  {/if}
</div>

<Dialog bind:open={dialogOpen}>
  <DialogContent class="sm:max-w-[600px] max-h-[90vh] overflow-y-auto">
    {#if createdToken === null}
      <DialogHeader>
        <DialogTitle>Create access token</DialogTitle>
        <DialogDescription>
          Give an AI agent read-only access to the data you choose, through the MCP endpoint.
        </DialogDescription>
      </DialogHeader>

      <form onsubmit={handleSubmit} class="space-y-4 py-4">
        <div class="space-y-2">
          <Label for="access-token-name">Name</Label>
          <Input
            id="access-token-name"
            type="text"
            placeholder="Claude Desktop"
            value={name}
            oninput={(e) => (name = e.currentTarget.value)}
            disabled={submitting}
            maxlength={100}
            autofocus
          />
          <p class="text-xs text-muted-foreground">Choose a name that tells you which agent uses this token.</p>
        </div>

        <fieldset class="space-y-2">
          <legend class="text-sm font-medium leading-none">Data kinds</legend>
          <div class="flex flex-wrap gap-x-6 gap-y-2 pt-1">
            {#each ACCESS_TOKEN_SCOPES as scope (scope)}
              <div class="flex items-center gap-2">
                <Checkbox
                  id="access-token-scope-{scope}"
                  checked={scopes.includes(scope)}
                  onCheckedChange={(v) => toggleScope(scope, v === true)}
                  disabled={submitting}
                />
                <Label for="access-token-scope-{scope}" class="font-normal">{SCOPE_LABELS[scope]}</Label>
              </div>
            {/each}
          </div>
          <p class="text-xs text-muted-foreground">Pick at least one. The agent can only read what you select.</p>
        </fieldset>

        <fieldset class="space-y-2">
          <legend class="text-sm font-medium leading-none">Projects</legend>
          <div class="space-y-2 pt-1">
            <label class="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="access-token-projects"
                checked={allProjects}
                onchange={() => (allProjects = true)}
                disabled={submitting}
              />
              All projects, including future ones
            </label>
            <label class="flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="access-token-projects"
                checked={!allProjects}
                onchange={() => (allProjects = false)}
                disabled={submitting}
              />
              Selected projects
            </label>
          </div>

          {#if !allProjects}
            <div class="space-y-2 rounded-md border border-input p-3">
              <Input
                type="search"
                placeholder="Search projects"
                aria-label="Search projects"
                value={search}
                oninput={(e) => (search = e.currentTarget.value)}
              />
              {#if projectsLoading}
                <div class="flex items-center gap-2 text-sm text-muted-foreground"><Spinner size="sm" /> Loading projects...</div>
              {:else if projectsError}
                <p class="text-sm text-destructive" role="alert">{projectsError}</p>
              {:else if visibleGroups.length === 0}
                <p class="text-sm text-muted-foreground">
                  {search.trim() ? 'No projects match your search' : 'No projects to select yet'}
                </p>
              {:else}
                <div class="max-h-48 space-y-3 overflow-y-auto">
                  {#each visibleGroups as group (group.id)}
                    <div class="space-y-1">
                      {#if group.name}
                        <p class="text-xs font-medium text-muted-foreground">{group.name}</p>
                      {/if}
                      {#each group.projects as project (project.id)}
                        <div class="flex items-center gap-2">
                          <Checkbox
                            id="access-token-project-{project.id}"
                            checked={selectedProjectIds.includes(project.id)}
                            onCheckedChange={(v) => toggleProject(project.id, v === true)}
                            disabled={submitting}
                          />
                          <Label for="access-token-project-{project.id}" class="font-normal">{project.name}</Label>
                        </div>
                      {/each}
                    </div>
                  {/each}
                </div>
              {/if}
              <p class="text-xs text-muted-foreground">
                {selectedProjectIds.length} selected
              </p>
              {#if selectedProjectIds.length === 0}
                <p class="text-xs text-muted-foreground">Select at least one project.</p>
              {/if}
            </div>
          {/if}
        </fieldset>

        <div class="space-y-2">
          <Label for="access-token-expiry">Expires</Label>
          <SelectField id="access-token-expiry" bind:value={expiry} options={EXPIRY_OPTIONS} disabled={submitting} />
        </div>

        {#if error}
          <div class="text-sm text-destructive bg-destructive/10 p-3 rounded-md" role="alert">{error}</div>
        {/if}

        <DialogFooter>
          <Button type="button" variant="outline" onclick={closeDialog} disabled={submitting}>Cancel</Button>
          <Button type="submit" disabled={!canSubmit} class="gap-2">
            {#if submitting}
              <Spinner size="sm" />
              Creating...
            {:else}
              <Plus class="w-4 h-4" />
              Create token
            {/if}
          </Button>
        </DialogFooter>
      </form>
    {:else}
      <DialogHeader>
        <DialogTitle>Access token created</DialogTitle>
        <DialogDescription>Add it to your agent's MCP configuration.</DialogDescription>
      </DialogHeader>

      <div class="space-y-4 py-4">
        <Alert.Root variant="destructive">
          <Alert.Title>Save this token now</Alert.Title>
          <Alert.Description>
            This is the only time you'll see this token. It will not be shown again. Copy it and store it
            securely. If you lose it, create a new one.
          </Alert.Description>
        </Alert.Root>

        <div class="space-y-2">
          <Label>Your access token</Label>
          <div class="flex gap-2 items-start">
            <div class="flex-1 min-w-0">
              <div class="font-mono text-sm bg-muted border border-input rounded-md px-3 py-2 break-all select-all cursor-text overflow-x-auto">
                {createdToken}
              </div>
            </div>
            <CopyButton value={createdToken} ariaLabel="Copy access token" />
          </div>
        </div>

        <McpConfigSnippet token={createdToken} />
      </div>

      <DialogFooter>
        <Button onclick={closeDialog}>Done</Button>
      </DialogFooter>
    {/if}
  </DialogContent>
</Dialog>

<ConfirmDialog
  bind:open={() => tokenToRevoke !== null, (v) => { if (!v) tokenToRevoke = null; }}
  title="Revoke access token"
  description="Revoke {tokenToRevoke?.name ?? 'this access token'}? Agents using it lose access immediately. This cannot be undone."
  confirmLabel="Revoke token"
  onConfirm={handleRevoke}
/>
