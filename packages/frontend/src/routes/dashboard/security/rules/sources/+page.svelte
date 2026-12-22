<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { onDestroy, untrack, type Snippet } from 'svelte';
  import { browser } from '$app/environment';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { toastStore } from '$lib/stores/toast';
  import { projectsAPI } from '$lib/api/projects';
  import { detectionPacksAPI } from '$lib/api/detection-packs';
  import { sourcesAPI, type SigmaHQSource, type SigmaRepository, type SourceStatus, type SyncRun } from '$lib/api/sigma-sources';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import RowMenu from '$lib/components/siem/shared/RowMenu.svelte';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn } from '$lib/components/app/data-table';
  import type { MoreAction } from '$lib/components/app/more-actions';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import { Button } from '$lib/components/ui/button';
  import { SelectField } from '$lib/components/ui/select';
  import Spinner from '$lib/components/Spinner.svelte';
  import DetectionPacksGalleryDialog from '$lib/components/DetectionPacksGalleryDialog.svelte';
  import RepositoryDialog from '$lib/components/siem/sources/RepositoryDialog.svelte';
  import SigmaHQSettingsDialog from '$lib/components/siem/sources/SigmaHQSettingsDialog.svelte';
  import { countSummary, shortCommit } from '$lib/components/siem/sources/source-text';
  import BookOpen from '@lucide/svelte/icons/book-open';
  import GitBranch from '@lucide/svelte/icons/git-branch';
  import Package from '@lucide/svelte/icons/package';
  import Plus from '@lucide/svelte/icons/plus';

  const POLL_MS = 5000;
  /** How long the page looks for a sync that was asked for and has not started yet. */
  const START_MS = 60_000;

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
  let settingsOpen = $state(false);
  let packsOpen = $state(false);
  let packs = $state<{ on: number; rules: number } | null>(null);
  /** The last sync of each source, by its id. */
  let lastRuns = $state<Record<string, SyncRun | undefined>>({});

  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');
  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  const canManage = $derived(
    $currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin'
  );

  let sequence = 0;
  let followUntil = 0;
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
      error = '';
      // While the page follows a sync, its result is read once, at the end.
      if (!quiet || !(sigmahq.syncing || repositories.some((r) => r.syncing))) loadRuns(organizationId, current);
    } catch (e) {
      if (current !== sequence || quiet) return;
      error = e instanceof Error ? e.message : 'Failed to load rule sources';
    } finally {
      if (current === sequence) {
        loading = false;
        // While something is being synced, or about to be, the page follows it.
        const syncing = repositories.some((r) => r.syncing) || !!sigmahq?.syncing;
        if (syncing) followUntil = 0;
        if (syncing || Date.now() < followUntil) {
          timer = setTimeout(() => load(organizationId, true), POLL_MS);
        }
      }
    }
  }

  /** What the last sync of each source did. The list does not wait for it. */
  async function loadRuns(organizationId: string, current: number) {
    const ids = ['sigmahq', ...repositories.map((r) => r.id)];
    const results = await Promise.allSettled(ids.map((id) => sourcesAPI.runs(organizationId, id)));
    if (current !== sequence) return;
    lastRuns = Object.fromEntries(ids.map((id, i) => {
      const result = results[i];
      return [id, result.status === 'fulfilled' ? result.value.runs[0] : undefined];
    }));
  }

  function loadPacks(organizationId: string) {
    detectionPacksAPI
      .listPacks(organizationId)
      .then((res) => {
        if ($currentOrganization?.id !== organizationId) return;
        const on = res.packs.filter((p) => p.enabled && p.category === 'security');
        packs = { on: on.length, rules: on.reduce((sum, p) => sum + p.generatedRulesCount, 0) };
      })
      .catch(() => (packs = null));
  }

  $effect(() => {
    const org = $currentOrganization?.id;
    if (!browser || !org) return;
    untrack(() => {
      repositories = [];
      sigmahq = null;
      lastRuns = {};
      packs = null;
      load(org);
      loadPacks(org);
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

  /** A sync starts a few seconds after it is asked for: the page looks for it. */
  function follow(work: Promise<unknown>) {
    return work.then(() => (followUntil = Date.now() + START_MS));
  }

  const syncRepository = (r: SigmaRepository) =>
    act(r.id, (org) => follow(sourcesAPI.syncRepository(r.id, org)), 'Sync asked for. It starts in a few seconds.');
  const setEnabled = (r: SigmaRepository, enabled: boolean) =>
    act(r.id, (org) => follow(sourcesAPI.updateRepository(r.id, org, { enabled })), enabled ? 'Resumed' : 'Paused');
  const followBranch = (r: SigmaRepository) =>
    act(r.id, (org) => follow(sourcesAPI.updateRepository(r.id, org, { pinnedCommit: null })), 'Following the branch again. A sync starts in a few seconds.');
  const syncSigmaHQ = () =>
    act('sigmahq', (org) => follow(sourcesAPI.syncSigmaHQ(org)), 'Sync asked for. It starts in a few seconds.');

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

  type Kind = 'sigmahq' | 'packs' | 'repository';
  interface Row {
    id: string;
    kind: Kind;
    name: string;
    /** Where it is, or what it is. */
    about: string;
    status: SourceStatus | null;
    paused: boolean;
    actions: MoreAction[];
  }

  const ICONS = { sigmahq: BookOpen, packs: Package, repository: GitBranch };
  const n = (value: number) => value.toLocaleString('en-US');
  const rules = (value: number) => `${n(value)} ${value === 1 ? 'rule' : 'rules'}`;

  const whereOf = (r: SigmaRepository) =>
    [
      `${r.url.replace(/^https:\/\//, '')}${r.branch ? ` @ ${r.branch}` : ''}${r.folder ? ` / ${r.folder}` : ''}`,
      r.pinnedCommit ? `kept at ${shortCommit(r.pinnedCommit)}` : r.currentCommit ? `at ${shortCommit(r.currentCommit)}` : '',
    ]
      .filter(Boolean)
      .join(' · ');

  const rows = $derived.by<Row[]>(() => {
    if (!sigmahq) return [];
    const hq = sigmahq;
    return [
      {
        id: 'sigmahq',
        kind: 'sigmahq',
        name: 'SigmaHQ',
        about: `Public rules${hq.pinnedRelease ? ` · kept at release ${hq.pinnedRelease}` : hq.currentRelease ? ` · release ${hq.currentRelease}` : ''}`,
        status: hq,
        paused: false,
        actions: [
          { label: 'See its changes', href: changesUrl('sigmahq') },
          { label: 'Results of each sync', href: '/dashboard/security/rules/sync-results' },
          ...(canManage
            ? [
                { label: 'Sync now', disabled: busy === 'sigmahq' || hq.syncing, onSelect: syncSigmaHQ },
                { label: 'Settings', onSelect: () => (settingsOpen = true) },
              ]
            : []),
        ],
      },
      {
        id: 'packs',
        kind: 'packs',
        name: 'Detection packs',
        about: 'Ready made sets that come with LogTide',
        status: null,
        paused: false,
        actions: [{ label: 'Browse the packs', onSelect: () => (packsOpen = true) }],
      },
      ...repositories.map((r): Row => ({
        id: r.id,
        kind: 'repository',
        name: r.name,
        about: whereOf(r),
        status: r,
        paused: !r.enabled,
        actions: [
          { label: 'See its changes', href: changesUrl(r.id) },
          ...(canManage
            ? [
                { label: 'Sync now', disabled: busy === r.id || r.syncing || !r.enabled, onSelect: () => syncRepository(r) },
                {
                  label: 'Edit',
                  disabled: r.syncing,
                  onSelect: () => {
                    editing = r;
                    dialogOpen = true;
                  },
                },
                ...(r.pinnedCommit
                  ? [{ label: 'Follow the branch again', disabled: busy === r.id || r.syncing, onSelect: () => followBranch(r) }]
                  : []),
                { label: r.enabled ? 'Pause' : 'Resume', disabled: busy === r.id, onSelect: () => setEnabled(r, !r.enabled) },
                {
                  label: 'Remove',
                  destructive: true,
                  onSelect: () => {
                    removing = r;
                    removeRules = 'keep';
                    removeOpen = true;
                  },
                },
              ]
            : []),
        ],
      })),
    ];
  });

  // svelte-check sees two copies of the Snippet type.
  const asSnippet = (s: unknown) => s as Snippet;
  const snip = (s: unknown) => s as Snippet<[Row]>;
  const columns = $derived<DataTableColumn<Row>[]>([
    { key: 'name', header: 'Source', class: 'w-full max-w-0 min-w-52', cell: snip(nameCell) },
    { key: 'rules', header: 'Rules', class: 'min-w-32 max-xl:hidden', cell: snip(rulesCell) },
    { key: 'sync', header: 'Last sync', class: 'min-w-48 max-w-72', cell: snip(syncCell) },
    { key: 'changes', header: 'Changes', class: 'whitespace-nowrap', cell: snip(changesCell) },
    { key: 'actions', header: '', class: 'w-10', cell: snip(actionsCell) },
  ]);
</script>

<svelte:head>
  <title>Rule sources - LogTide</title>
</svelte:head>

{#snippet nameCell(row: Row)}
  {@const Icon = ICONS[row.kind]}
  {@const look = 'block max-w-full truncate rounded-sm text-left font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring'}
  <div class="flex items-center gap-2.5">
    <Icon class="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    <div class="min-w-0 flex-1">
      {#if row.kind === 'packs'}
        <button type="button" class={look} onclick={() => (packsOpen = true)}>{row.name}</button>
      {:else}
        <a class={look} href={changesUrl(row.id)} title={row.name}>{row.name}</a>
      {/if}
      <p class="truncate text-xs text-muted-foreground max-md:whitespace-normal max-md:break-all" title={row.about}>{row.about}</p>
    </div>
  </div>
{/snippet}
{#snippet rulesCell(row: Row)}
  {#if row.status}
    <p>{rules(row.status.rules.total)}</p>
    <p class="text-xs text-muted-foreground">
      {n(row.status.rules.running)} running{#if row.status.rules.removed > 0}, {n(row.status.rules.removed)} no longer in the source{/if}
    </p>
  {:else if packs}
    <p>{rules(packs.rules)}</p>
    <p class="text-xs text-muted-foreground">{packs.on === 0 ? 'No pack on' : `${n(packs.on)} ${packs.on === 1 ? 'pack' : 'packs'} on`}</p>
  {/if}
{/snippet}
{#snippet syncCell(row: Row)}
  {#if !row.status}
    <span class="text-muted-foreground">Updated with LogTide</span>
  {:else}
    {@const status = row.status}
    {@const run = lastRuns[row.id]}
    {#if status.syncing}
      <p role="status" class="inline-flex items-center gap-2"><Spinner size="sm" /> Syncing now</p>
    {:else if status.problem}
      <p class="text-destructive-text">Failed{#if status.failingSince}{' '}since <Timestamp value={status.failingSince} relative />{/if}</p>
    {:else if row.paused}
      <p>Paused</p>
    {:else if status.lastSuccessAt}
      <p>Synced <Timestamp value={status.lastSuccessAt} relative /></p>
    {:else if row.kind === 'repository' && !status.lastCheckedAt}
      <p class="text-muted-foreground">Waiting for the first sync</p>
    {:else}
      <p class="text-muted-foreground">Never synced</p>
    {/if}
    <p class="truncate text-xs text-muted-foreground max-md:whitespace-normal" title={status.problem?.message}>
      {#if status.problem}
        {status.problem.message}
      {:else if row.paused}
        The rules stay as they are
      {:else if run?.success && status.lastSuccessAt}
        {countSummary(run)}
      {:else if status.nextCheckAt}
        Next check <Timestamp value={status.nextCheckAt} precision="minute" />
      {/if}
    </p>
  {/if}
{/snippet}
{#snippet changesCell(row: Row)}
  {#if row.status?.waitingRunId}
    <a class="font-medium text-primary-text underline underline-offset-2" href={changesUrl(row.id, row.status.waitingRunId)}>
      {canManage ? 'Review changes' : 'See changes'}
    </a>
    <p class="text-xs text-muted-foreground">Nothing changed yet</p>
  {:else}
    <span class="text-muted-foreground">None waiting</span>
  {/if}
{/snippet}
{#snippet actionsCell(row: Row)}<RowMenu name={row.name} actions={row.actions} />{/snippet}
{#snippet mobileRow(row: Row)}
  <div class="flex items-start gap-2 text-sm">
    <div class="min-w-0 flex-1 space-y-2">
      {@render nameCell(row)}
      {@render rulesCell(row)}
      <div>{@render syncCell(row)}</div>
      {#if row.status?.waitingRunId}<div>{@render changesCell(row)}</div>{/if}
    </div>
    {@render actionsCell(row)}
  </div>
{/snippet}
{#snippet noKey()}
  <p class="text-sm" role="note">
    Private repositories need an encryption key. Run
    <code class="font-mono text-xs">openssl rand -base64 32</code>, set the result as
    <code class="font-mono text-xs">LOGTIDE_ENCRYPTION_KEY</code> in the .env file and restart LogTide.
  </p>
{/snippet}

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <SecurityHeader
    section="sources"
    description="Where detection rules come from, how they are kept up to date and what each sync changes."
    more={[
      { label: 'Results of each SigmaHQ sync', href: '/dashboard/security/rules/sync-results' },
      { label: 'Changes from SigmaHQ', href: changesUrl('sigmahq') },
    ]}
  >
    {#snippet primary()}
      {#if canManage}
        <Button {@attach shortcutKey(PAGE_KEYS.create, 'Add repository')}
          size="sm"
          class="max-md:h-11 max-md:flex-1"
          disabled={loading || !!error}
          onclick={() => {
            editing = null;
            dialogOpen = true;
          }}
        >
          <Plus aria-hidden="true" />
          Add repository
        </Button>
      {/if}
    {/snippet}
  </SecurityHeader>

  <ListPanel
    label="Rule sources"
    count={error || loading ? null : rows.length}
    noun={['source', 'sources']}
    note={canManage ? undefined : 'Only owners and admins can change rule sources'}
    {loading}
    notices={!loading && !error && !encryptionAvailable ? asSnippet(noKey) : undefined}
  >
    {#if error}
      <EmptyState variant="error" title="Could not load rule sources" description={error}>
        {#snippet actions()}
          <Button variant="outline" size="sm" onclick={() => $currentOrganization && load($currentOrganization.id)}>Retry</Button>
        {/snippet}
      </EmptyState>
    {:else}
      <DataTable
        {columns}
        {rows}
        rowKey={(row: Row) => row.id}
        loading={loading && rows.length === 0}
        mobileRow={snip(mobileRow)}
        mobileSkeletonClass="h-36"
        rowHref={(row: Row) => (row.kind === 'packs' ? undefined : changesUrl(row.id))}
      />
      {#if !loading && repositories.length === 0}
        <p class="px-1 pt-3 text-sm text-muted-foreground">
          Do you keep rules of your own in git? Add the repository and LogTide follows it.
        </p>
      {/if}
    {/if}
  </ListPanel>
</div>

{#if $currentOrganization}
  <RepositoryDialog
    bind:open={dialogOpen}
    organizationId={$currentOrganization.id}
    {projects}
    {encryptionAvailable}
    repository={editing}
    onSaved={() => {
      followUntil = Date.now() + START_MS;
      if ($currentOrganization) void load($currentOrganization.id, true);
    }}
  />
  {#if sigmahq}
    <SigmaHQSettingsDialog
      bind:open={settingsOpen}
      organizationId={$currentOrganization.id}
      source={sigmahq}
      onSaved={() => $currentOrganization && load($currentOrganization.id, true)}
    />
  {/if}
  <DetectionPacksGalleryDialog
    bind:open={packsOpen}
    organizationId={$currentOrganization.id}
    categories={['security']}
    {canManage}
    onSuccess={() => $currentOrganization && loadPacks($currentOrganization.id)}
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
