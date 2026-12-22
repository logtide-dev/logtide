<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { browser } from '$app/environment';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { toastStore } from '$lib/stores/toast';
  import { projectsAPI } from '$lib/api/projects';
  import {
    sourcesAPI,
    type SigmaHQSource,
    type SigmaRepository,
    type SourceRuleState,
    type SourceUpdateMode,
  } from '$lib/api/sigma-sources';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { SelectField } from '$lib/components/ui/select';
  import Spinner from '$lib/components/Spinner.svelte';
  import RepositoryDialog from '$lib/components/siem/sources/RepositoryDialog.svelte';
  import SourceStatusLine from '$lib/components/siem/sources/SourceStatusLine.svelte';
  import { RULE_STATES, shortCommit, UPDATE_MODES } from '$lib/components/siem/sources/source-text';

  const POLL_MS = 5000;

  let repositories = $state<SigmaRepository[]>([]);
  let sigmahq = $state<SigmaHQSource | null>(null);
  let projects = $state<Array<{ id: string; name: string }>>([]);
  let encryptionAvailable = $state(true);
  let loading = $state(true);
  let error = $state('');
  let busy = $state<string | null>(null);
  let dialogOpen = $state(false);
  let editing = $state<SigmaRepository | null>(null);
  let removeOpen = $state(false);
  let removing = $state<SigmaRepository | null>(null);
  let removeRules = $state('keep');
  let release = $state('');

  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');
  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  const canManage = $derived(
    $currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin'
  );

  let sequence = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  onDestroy(() => clearTimeout(timer));

  async function load(organizationId: string, quiet = false) {
    const current = ++sequence;
    clearTimeout(timer);
    if (!quiet) {
      loading = true;
      error = '';
    }
    try {
      const [repos, hq] = await Promise.all([
        sourcesAPI.repositories(organizationId),
        sourcesAPI.sigmahq(organizationId),
      ]);
      if (current !== sequence) return;
      repositories = repos.repositories;
      encryptionAvailable = repos.encryptionAvailable;
      sigmahq = hq.sigmahq;
      release = hq.sigmahq.pinnedRelease ?? '';
      error = '';
    } catch (e) {
      if (current !== sequence || quiet) return;
      error = e instanceof Error ? e.message : 'Failed to load rule sources';
    } finally {
      if (current === sequence) {
        loading = false;
        // While something is being synced the page follows it.
        if (repositories.some((r) => r.syncing) || sigmahq?.syncing) {
          timer = setTimeout(() => load(organizationId, true), POLL_MS);
        }
      }
    }
  }

  $effect(() => {
    const org = $currentOrganization?.id;
    if (!browser || !org) return;
    untrack(() => {
      repositories = [];
      sigmahq = null;
      load(org);
    });
    projectsAPI
      .getProjects(org)
      .then((res) => (projects = res.projects.map((p) => ({ id: p.id, name: p.name }))))
      .catch(() => (projects = []));
  });

  /** One change to one source, then the page again. */
  async function act(key: string, work: (organizationId: string) => Promise<unknown>, done: string) {
    const org = $currentOrganization?.id;
    if (!org) return;
    busy = key;
    try {
      await work(org);
      toastStore.success(done);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'That did not work');
    } finally {
      busy = null;
      await load(org, true);
    }
  }

  const syncRepository = (r: SigmaRepository) =>
    act(r.id, (org) => sourcesAPI.syncRepository(r.id, org), 'Sync asked for. It starts in a few seconds.');
  const setEnabled = (r: SigmaRepository, enabled: boolean) =>
    act(r.id, (org) => sourcesAPI.updateRepository(r.id, org, { enabled }), enabled ? 'Resumed' : 'Paused');
  const followBranch = (r: SigmaRepository) =>
    act(r.id, (org) => sourcesAPI.updateRepository(r.id, org, { pinnedCommit: null }), 'Following the branch again. A sync starts in a few seconds.');
  const syncSigmaHQ = () =>
    act('sigmahq', (org) => sourcesAPI.syncSigmaHQ(org), 'Sync asked for. It starts in a few seconds.');
  const updateSigmaHQ = (changes: Parameters<typeof sourcesAPI.updateSigmaHQ>[1]) =>
    act('sigmahq', (org) => sourcesAPI.updateSigmaHQ(org, changes), 'SigmaHQ settings saved');

  async function remove() {
    const org = $currentOrganization?.id;
    const target = removing;
    if (!org || !target) return;
    try {
      const res = await sourcesAPI.removeRepository(target.id, org, removeRules as 'keep' | 'delete');
      toastStore.success(
        removeRules === 'delete'
          ? `Repository removed with ${res.rules.toLocaleString('en-US')} rules`
          : 'Repository removed. Its rules stay.',
      );
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not remove the repository');
      throw e;
    }
    await load(org, true);
  }

  const changesUrl = (source: string, run?: string | null) =>
    `/dashboard/security/rules/sources/changes?source=${source}${run ? `&run=${run}` : ''}`;
</script>

<svelte:head>
  <title>Rule sources - LogTide</title>
</svelte:head>

{#snippet waiting(source: string, run: string)}
  <p class="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/50 bg-warning/10 px-3 py-2 text-sm" role="status">
    <span>Changes wait for a decision. Nothing has changed yet.</span>
    <Button size="sm" href={changesUrl(source, run)}>{canManage ? 'Review changes' : 'See changes'}</Button>
  </p>
{/snippet}

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <SecurityHeader
    section="rules"
    description="Where detection rules come from, how they are kept up to date and what each sync changes."
    more={[
      { label: 'Results of each SigmaHQ sync', href: '/dashboard/security/rules/sync-results' },
      { label: 'Changes from SigmaHQ', href: changesUrl('sigmahq') },
    ]}
  >
    {#snippet primary()}
      {#if canManage}
        <Button
          size="sm"
          class="max-md:h-11 max-md:flex-1"
          disabled={loading || !!error}
          onclick={() => {
            editing = null;
            dialogOpen = true;
          }}
        >
          Add repository
        </Button>
      {/if}
    {/snippet}
  </SecurityHeader>

  {#if !canManage}
    <p class="mb-4 text-sm text-muted-foreground">Only owners and admins can change rule sources.</p>
  {/if}

  {#if error}
    <EmptyState variant="error" title="Could not load rule sources" description={error}>
      {#snippet actions()}
        <Button variant="outline" onclick={() => $currentOrganization && load($currentOrganization.id)}>Retry</Button>
      {/snippet}
    </EmptyState>
  {:else if loading}
    <p role="status" class="flex items-center gap-2 text-sm text-muted-foreground"><Spinner size="sm" /> Loading rule sources</p>
  {:else}
    <div class="space-y-8">
      {#if !encryptionAvailable}
        <p class="rounded-md border border-border bg-muted/50 px-3 py-2 text-sm" role="note">
          Private repositories need an encryption key. Run
          <code class="font-mono text-xs">openssl rand -base64 32</code>, set the result as
          <code class="font-mono text-xs">LOGTIDE_ENCRYPTION_KEY</code> in the .env file and restart LogTide.
        </p>
      {/if}

      {#if sigmahq}
        <section aria-labelledby="sigmahq-title" class="space-y-3 rounded-lg border bg-card p-4">
          <div class="flex flex-wrap items-center justify-between gap-3">
            <h2 id="sigmahq-title" class="text-lg font-semibold">SigmaHQ</h2>
            <div class="flex flex-wrap gap-2">
              <Button variant="outline" size="sm" href={changesUrl('sigmahq')}>History</Button>
              {#if canManage}
                <Button variant="outline" size="sm" disabled={busy === 'sigmahq' || sigmahq.syncing} aria-label="Sync SigmaHQ now" onclick={syncSigmaHQ}>
                  Sync now
                </Button>
              {/if}
            </div>
          </div>
          <p class="text-sm">
            {sigmahq.currentRelease ? `Rules are at release ${sigmahq.currentRelease}.` : 'No release has been applied yet.'}
            Choose which rules to import from the detection rules page; a sync updates the ones you have.
          </p>
          <SourceStatusLine source={sigmahq} />
          {#if sigmahq.waitingRunId}{@render waiting('sigmahq', sigmahq.waitingRunId)}{/if}
          {#if canManage}
            <div class="grid gap-3 border-t pt-3 sm:grid-cols-3">
              <div class="space-y-1">
                <span class="text-xs font-medium text-muted-foreground">When a release comes out</span>
                <SelectField
                  aria-label="SigmaHQ: when a release comes out"
                  class="h-10 w-full"
                  disabled={busy === 'sigmahq'}
                  value={sigmahq.updateMode}
                  options={UPDATE_MODES}
                  onValueChange={(v) => updateSigmaHQ({ updateMode: v as SourceUpdateMode })}
                />
              </div>
              <div class="space-y-1">
                <span class="text-xs font-medium text-muted-foreground">Imported rules start in</span>
                <SelectField
                  aria-label="SigmaHQ: imported rules start in"
                  class="h-10 w-full"
                  disabled={busy === 'sigmahq'}
                  value={sigmahq.initialState}
                  options={RULE_STATES}
                  onValueChange={(v) => updateSigmaHQ({ initialState: v as SourceRuleState })}
                />
              </div>
              <form
                class="space-y-1"
                onsubmit={(e) => {
                  e.preventDefault();
                  updateSigmaHQ({ pinnedRelease: release.trim() || null });
                }}
              >
                <label class="text-xs font-medium text-muted-foreground" for="sigmahq-release">Stay on release</label>
                <div class="flex gap-2">
                  <Input id="sigmahq-release" list="sigmahq-releases" placeholder="Follow the newest" bind:value={release} />
                  <Button type="submit" variant="outline" disabled={busy === 'sigmahq' || release.trim() === (sigmahq.pinnedRelease ?? '')}>
                    Save
                  </Button>
                </div>
                <datalist id="sigmahq-releases">
                  {#each sigmahq.releases as r (r.tag)}<option value={r.tag}></option>{/each}
                </datalist>
              </form>
            </div>
          {/if}
        </section>
      {/if}

      <section aria-labelledby="repositories-title" class="space-y-3">
        <h2 id="repositories-title" class="text-lg font-semibold">Git repositories</h2>
        {#if repositories.length === 0}
          <p class="rounded-lg border px-4 py-6 text-center text-sm text-muted-foreground">
            No repository connected. Keep your own rules in git and LogTide follows it.
          </p>
        {:else}
          <ul class="space-y-3">
            {#each repositories as r (r.id)}
              <li class="space-y-3 rounded-lg border bg-card p-4" aria-label={r.name}>
                <div class="flex flex-wrap items-start justify-between gap-3">
                  <div class="min-w-0">
                    <h3 class="font-semibold">{r.name}</h3>
                    <p class="break-all font-mono text-xs text-muted-foreground">
                      {r.url}{r.branch ? ` @ ${r.branch}` : ''}{r.folder ? ` / ${r.folder}` : ''}
                    </p>
                  </div>
                  <div class="flex flex-wrap gap-2">
                    <Button variant="outline" size="sm" href={changesUrl(r.id)}>History</Button>
                    {#if canManage}
                      <Button variant="outline" size="sm" aria-label="Sync {r.name} now" disabled={busy === r.id || r.syncing || !r.enabled} onclick={() => syncRepository(r)}>
                        Sync now
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        aria-label="Edit {r.name}"
                        disabled={r.syncing}
                        onclick={() => {
                          editing = r;
                          dialogOpen = true;
                        }}
                      >
                        Edit
                      </Button>
                      <Button variant="outline" size="sm" aria-label="{r.enabled ? 'Pause' : 'Resume'} {r.name}" disabled={busy === r.id} onclick={() => setEnabled(r, !r.enabled)}>
                        {r.enabled ? 'Pause' : 'Resume'}
                      </Button>
                      <Button
                        variant="ghost"
                        size="sm"
                        aria-label="Remove {r.name}"
                        onclick={() => {
                          removing = r;
                          removeRules = 'keep';
                          removeOpen = true;
                        }}
                      >
                        Remove
                      </Button>
                    {/if}
                  </div>
                </div>
                <SourceStatusLine source={r} paused={!r.enabled} />
                {#if r.pinnedCommit}
                  <p class="flex flex-wrap items-center gap-2 text-sm">
                    <span>
                      Kept at commit <span class="font-mono text-xs" title={r.pinnedCommit}>{shortCommit(r.pinnedCommit)}</span>.
                      New commits of the branch are not taken.
                    </span>
                    {#if canManage}
                      <Button variant="outline" size="sm" aria-label="{r.name}: follow the branch" disabled={busy === r.id || r.syncing} onclick={() => followBranch(r)}>
                        Follow the branch
                      </Button>
                    {/if}
                  </p>
                {:else if r.currentCommit}
                  <p class="text-sm text-muted-foreground">
                    At commit <span class="font-mono text-xs" title={r.currentCommit}>{shortCommit(r.currentCommit)}</span>.
                  </p>
                {/if}
                {#if r.waitingRunId}{@render waiting(r.id, r.waitingRunId)}{/if}
              </li>
            {/each}
          </ul>
        {/if}
      </section>
    </div>
  {/if}
</div>

{#if $currentOrganization}
  <RepositoryDialog
    bind:open={dialogOpen}
    organizationId={$currentOrganization.id}
    {projects}
    {encryptionAvailable}
    repository={editing}
    onSaved={() => $currentOrganization && load($currentOrganization.id, true)}
  />
{/if}

<ConfirmDialog
  bind:open={removeOpen}
  title="Remove repository"
  description={removing
    ? `Remove "${removing.name}"? It has ${removing.rules.total.toLocaleString('en-US')} rules.`
    : ''}
  confirmLabel="Remove repository"
  onConfirm={remove}
>
  <SelectField
    aria-label="What happens to its rules"
    class="h-10 w-full"
    bind:value={removeRules}
    options={[
      { value: 'keep', label: 'Keep its rules' },
      { value: 'delete', label: 'Delete its rules too (cannot be undone)' },
    ]}
  />
</ConfirmDialog>
