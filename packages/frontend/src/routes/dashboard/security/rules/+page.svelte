<script lang="ts">
  import { untrack } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import { SIGMA_READINESS_STATES, SIGMA_RULE_STATES } from '@logtide/shared';
  import type { SigmaLevel, SigmaReadinessState, SigmaRuleSortKey, SigmaRuleSource, SigmaRuleListItem, SigmaRuleListQuery, SigmaRuleMatching, SigmaRuleState } from '@logtide/shared';
  import { currentOrganization } from '$lib/stores/organization';
  import { sigmaAPI, type SigmaRule } from '$lib/api/sigma';
  import { detectionPacksAPI } from '$lib/api/detection-packs';
  import { sigmaTuningAPI } from '$lib/api/sigma-tuning';
  import { projectsAPI } from '$lib/api/projects';
  import { toastStore } from '$lib/stores/toast';
  import { layoutStore } from '$lib/stores/layout';
  import RefreshControl from '$lib/components/app/RefreshControl.svelte';
  import { createAutoRefresh } from '$lib/utils/auto-refresh.svelte';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Pagination from '$lib/components/app/Pagination.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import type { DataTableSort } from '$lib/components/app/data-table';
  import { Button } from '$lib/components/ui/button';
  import SigmaRulesTable from '$lib/components/siem/rules/SigmaRulesTable.svelte';
  import RuleFilters from '$lib/components/siem/rules/RuleFilters.svelte';
  import ImportRuleDialog from '$lib/components/siem/rules/ImportRuleDialog.svelte';
  import PromoteRulesDialog from '$lib/components/siem/rules/PromoteRulesDialog.svelte';
  import { EMPTY_RULE_FILTERS, type RuleFilterValue } from '$lib/components/siem/rules/rule-filters';
  import RuleViews from '$lib/components/siem/rules/RuleViews.svelte';
  import { hiddenColumns, storeHiddenColumns } from '$lib/components/siem/rules/rule-views';
  import SigmaSyncDialog from '$lib/components/SigmaSyncDialog.svelte';
  import DetectionPacksGalleryDialog from '$lib/components/DetectionPacksGalleryDialog.svelte';
  import EditSigmaChannelsDialog from '$lib/components/EditSigmaChannelsDialog.svelte';
  import Package from '@lucide/svelte/icons/package';
  import Download from '@lucide/svelte/icons/download';
  import FileUp from '@lucide/svelte/icons/file-up';
  import { cannotMatchNow, READINESS_STATES } from '$lib/components/siem/rules/readiness';
  import { RULE_STATE_OPTIONS, stateLabel, undoGroups } from '$lib/components/siem/rules/rule-states';
  import { sourcesAPI } from '$lib/api/sigma-sources';

  const PAGE_SIZE = 25;
  const SORT_KEYS: SigmaRuleSortKey[] = ['title', 'level', 'hits7d', 'lastFiredAt', 'createdAt'];

  let rules = $state<SigmaRuleListItem[]>([]);
  let total = $state(0);
  let loading = $state(false);
  let error = $state('');
  let selected = $state<string[]>([]);
  let movingId = $state<string | null>(null);
  let packNames = $state<Record<string, string>>({});
  let projects = $state<Array<{ id: string; name: string }>>([]);
  let rechecking = $state(false);
  let hidden = $state(hiddenColumns());
  // Every rule the filters match, once someone asked for all of them.
  let allMatching = $state<SigmaRuleMatching | null>(null);
  let selectingAll = $state(false);
  let exporting = $state(false);

  let showImport = $state(false);
  let showSync = $state(false);
  let showPacks = $state(false);
  let showBulkDelete = $state(false);
  let showChannels = $state(false);
  let channelsRule = $state<SigmaRuleListItem | null>(null);
  // A promotion waiting for its figures to be read.
  let showPromote = $state(false);
  let promotion = $state<{
    ids: string[];
    others: number;
    cannotMatch: number;
    reason: string | null;
    rule: SigmaRuleListItem | null;
  }>({ ids: [], others: 0, cannotMatch: 0, reason: null, rule: null });

  // Rule changes are for owners and admins; members read the rules.
  const canManage = $derived(
    $currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin'
  );

  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');

  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  function list(name: string): string[] {
    const raw = page.url.searchParams.get(name);
    return raw ? raw.split(',').filter(Boolean) : [];
  }

  const filters = $derived<RuleFilterValue>({
    q: page.url.searchParams.get('q') ?? '',
    severity: list('severity'),
    tactic: list('tactic'),
    source: list('source'),
    readiness: list('readiness').filter((v) => READINESS_STATES.some((s) => s.value === v)),
    project: page.url.searchParams.get('project') ?? '',
    quiet: page.url.searchParams.get('quiet') === 'true',
    neverFired: page.url.searchParams.get('fired') === 'false',
    state: list('state').filter((v) => RULE_STATE_OPTIONS.some((s) => s.value === v)),
  });

  const pageNumber = $derived(Math.max(1, Number(page.url.searchParams.get('page')) || 1));

  const sortKey = $derived.by(() => {
    const raw = page.url.searchParams.get('sort');
    return SORT_KEYS.find((k) => k === raw);
  });
  const sortDir = $derived<'asc' | 'desc'>(page.url.searchParams.get('dir') === 'asc' ? 'asc' : 'desc');

  const filtersActive = $derived(
    filters.q !== '' ||
      filters.severity.length > 0 ||
      filters.tactic.length > 0 ||
      filters.source.length > 0 ||
      filters.readiness.length > 0 ||
      filters.project !== '' ||
      filters.quiet ||
      filters.neverFired ||
      filters.state.length > 0,
  );

  // The DataTable binds this; changes are pushed back into the URL below.
  let tableSort = $state<DataTableSort | undefined>(undefined);

  $effect(() => {
    const next = sortKey && sortKey !== 'createdAt' ? { key: sortKey, dir: sortDir } : undefined;
    const cur = untrack(() => tableSort);
    if (cur?.key !== next?.key || cur?.dir !== next?.dir) tableSort = next;
  });

  $effect(() => {
    const current = tableSort;
    if (!current) return;
    if (current.key === sortKey && current.dir === sortDir) return;
    setParams({ sort: current.key, dir: current.dir, page: null });
  });

  function setParams(patch: Record<string, string | string[] | null>) {
    const params = new URLSearchParams(page.url.searchParams);
    for (const [key, value] of Object.entries(patch)) {
      const text = Array.isArray(value) ? value.join(',') : value;
      if (!text) params.delete(key);
      else params.set(key, text);
    }
    const qs = params.toString();
    goto(qs ? `?${qs}` : page.url.pathname, { replaceState: true, keepFocus: true, noScroll: true });
  }

  function onFiltersChange(next: RuleFilterValue) {
    setParams({
      q: next.q,
      severity: next.severity,
      tactic: next.tactic,
      source: next.source,
      readiness: next.readiness,
      project: next.project,
      quiet: next.quiet ? 'true' : null,
      fired: next.neverFired ? 'false' : null,
      state: next.state,
      page: null,
    });
  }

  /** What the filters mean to the API, for the list and for everything it matches. */
  function filterQuery(organizationId: string): SigmaRuleListQuery {
    return {
      organizationId,
      search: filters.q || undefined,
      severity: filters.severity.length ? (filters.severity as SigmaLevel[]) : undefined,
      tactic: filters.tactic.length ? filters.tactic : undefined,
      source: filters.source.length ? (filters.source as SigmaRuleSource[]) : undefined,
      state: filters.state.length ? (filters.state as SigmaRuleState[]) : undefined,
      readiness: filters.readiness.length ? (filters.readiness as SigmaReadinessState[]) : undefined,
      projectId: filters.project || undefined,
      quiet: filters.quiet || undefined,
      fired: filters.neverFired ? false : undefined,
      // Reliability, database and business packs are managed from Alerts.
      category: ['security'],
    };
  }

  // A selection of everything belongs to the filters it was made with.
  const filterKey = $derived(JSON.stringify([$currentOrganization?.id, filters]));
  $effect(() => {
    filterKey;
    untrack(() => {
      if (allMatching) clearSelection();
    });
  });

  const selectedCount = $derived(allMatching ? allMatching.rules.length : selected.length);
  const pageSelected = $derived(rules.length > 0 && rules.every((r) => selected.includes(r.id)));

  // Unticking a row means the choice is by hand again.
  $effect(() => {
    if (allMatching && rules.length > 0 && !loading && !pageSelected) {
      untrack(() => (allMatching = null));
    }
  });

  function clearSelection() {
    selected = [];
    allMatching = null;
  }

  async function selectAll() {
    const org = $currentOrganization;
    if (!org) return;
    selectingAll = true;
    const asked = filterKey;
    try {
      const result = await sigmaTuningAPI.matchingRules(filterQuery(org.id));
      if (asked !== filterKey) return;
      selected = rules.map((r) => r.id);
      allMatching = result;
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not select every rule');
    } finally {
      selectingAll = false;
    }
  }

  async function exportCsv() {
    const org = $currentOrganization;
    if (!org) return;
    exporting = true;
    try {
      const url = URL.createObjectURL(await sigmaTuningAPI.rulesCsv(filterQuery(org.id)));
      const link = document.createElement('a');
      link.href = url;
      link.download = 'detection-rules.csv';
      link.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not export the rules');
    } finally {
      exporting = false;
    }
  }

  let loadSequence = 0;

  // A tick (quiet) shows no loading state and keeps the table when the answer fails.
  async function load(quiet = false) {
    const org = $currentOrganization;
    if (!org || (quiet && loading)) return;
    const current = ++loadSequence;
    if (!quiet) {
      loading = true;
      error = '';
    }
    try {
      const res = await sigmaAPI.listRules({
        ...filterQuery(org.id),
        page: pageNumber,
        pageSize: PAGE_SIZE,
        sortBy: sortKey,
        sortOrder: sortKey ? sortDir : undefined,
      });
      if (current !== loadSequence) return;
      error = '';
      rules = res.rules;
      total = res.total;
      selected = selected.filter((id) => res.rules.some((r) => r.id === id));
    } catch (e) {
      if (current !== loadSequence || quiet) return;
      error = e instanceof Error ? e.message : 'Failed to load detection rules';
    } finally {
      if (current === loadSequence) loading = false;
    }
  }

  const autoRefresh = createAutoRefresh({
    key: 'security-rules',
    onRefresh: (reason) => load(reason === 'auto'),
    disabled: () => !$currentOrganization,
  });

  // Reload when the organization or any URL filter changes.
  $effect(() => {
    if (!browser || !$currentOrganization) {
      rules = [];
      total = 0;
      return;
    }
    page.url.search;
    $currentOrganization.id;
    load();
  });

  $effect(() => {
    const org = $currentOrganization;
    if (!browser || !org) return;
    detectionPacksAPI
      .listPacks(org.id)
      .then((res) => {
        packNames = Object.fromEntries((res.packs ?? []).map((p) => [p.id, p.name]));
      })
      .catch(() => {
        // Source column falls back to the humanised pack id.
      });
  });

  $effect(() => {
    const org = $currentOrganization;
    if (!browser || !org) return;
    projectsAPI
      .getProjects(org.id)
      .then((res) => (projects = res.projects.map((p) => ({ id: p.id, name: p.name }))))
      .catch(() => (projects = []));
  });

  // Sources whose changes wait for a decision. Without the sources API, none.
  let waitingSources = $state<Array<{ id: string; name: string; run: string }>>([]);
  $effect(() => {
    const org = $currentOrganization?.id;
    if (!browser || !org) return;
    waitingSources = [];
    Promise.allSettled([sourcesAPI.repositories(org), sourcesAPI.sigmahq(org)]).then(([repos, hq]) => {
      if ($currentOrganization?.id !== org) return;
      const found = repos.status === 'fulfilled' ? repos.value.repositories : [];
      waitingSources = [
        ...(hq.status === 'fulfilled' && hq.value.sigmahq.waitingRunId
          ? [{ id: 'sigmahq', name: 'SigmaHQ', run: hq.value.sigmahq.waitingRunId }]
          : []),
        ...found.flatMap((r) => (r.waitingRunId ? [{ id: r.id, name: r.name, run: r.waitingRunId }] : [])),
      ];
    });
  });

  async function recheck() {
    const org = $currentOrganization;
    if (!org) return;
    rechecking = true;
    try {
      await sigmaTuningAPI.recheckReadiness(org.id);
      toastStore.success('Rules are being compared with your logs again. Refresh in a few minutes.');
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not ask for a new check');
    } finally {
      rechecking = false;
    }
  }

  function show(rule: SigmaRuleListItem, to: SigmaRuleState) {
    rules = rules.map((r) => (r.id === rule.id ? { ...r, state: to, enabled: to === 'production' } : r));
  }

  // Out of test only after its figures were on screen, and into production
  // without a warning only when the rule can find something.
  function chooseState(rule: SigmaRuleListItem, state: SigmaRuleState) {
    const reason = cannotMatchNow(rule);
    if (state !== 'production' || (rule.state !== 'test' && !reason)) return moveOne(rule, state);
    // The field already shows the choice; say so, or cancelling could not put it back.
    show(rule, state);
    const tested = rule.state === 'test';
    promotion = { ids: tested ? [rule.id] : [], others: tested ? 0 : 1, cannotMatch: reason ? 1 : 0, reason, rule };
    showPromote = true;
  }

  function cancelPromotion() {
    if (promotion.rule) show(promotion.rule, promotion.rule.state);
  }

  async function promote() {
    if (promotion.rule) await moveOne(promotion.rule, 'production');
    else await bulk('production');
  }

  /** How many of the rules about to move to production find nothing now. */
  async function countCannotMatch(): Promise<number> {
    const moving = (state: SigmaRuleState) => state !== 'production';
    if (!allMatching) {
      return rules.filter((r) => selected.includes(r.id) && moving(r.state) && cannotMatchNow(r)).length;
    }
    const org = $currentOrganization;
    if (!org) return 0;
    // Everything that matches is not on screen: the server counts it.
    const query = filterQuery(org.id);
    const readiness = SIGMA_READINESS_STATES.filter(
      (s) => (s === 'missing_fields' || s === 'no_logs') && (!query.readiness || query.readiness.includes(s)),
    );
    const state = SIGMA_RULE_STATES.filter((s) => moving(s) && (!query.state || query.state.includes(s)));
    if (readiness.length === 0 || state.length === 0) return 0;
    try {
      const res = await sigmaAPI.listRules({ ...query, readiness, state, page: 1, pageSize: 1 });
      return res.total;
    } catch {
      toastStore.error('Could not check which of the rules cannot match your logs');
      return 0;
    }
  }

  async function bulkProduction() {
    const known = allMatching ? allMatching.rules : rules.filter((r) => selected.includes(r.id));
    const ids = known.filter((r) => r.state === 'test').map((r) => r.id);
    const count = selectedCount;
    const cannotMatch = await countCannotMatch();
    if (ids.length === 0 && cannotMatch === 0) return bulk('production').catch(() => {});
    const only = count === 1 ? rules.find((r) => selected.includes(r.id)) : undefined;
    promotion = { ids, others: count - ids.length, cannotMatch, reason: only ? cannotMatchNow(only) : null, rule: null };
    showPromote = true;
  }

  async function moveOne(rule: SigmaRuleListItem, state: SigmaRuleState) {
    const org = $currentOrganization;
    if (!org) return;
    show(rule, state);
    movingId = rule.id;
    try {
      await sigmaAPI.updateRule(rule.id, { organizationId: org.id, state });
    } catch (e) {
      show(rule, rule.state);
      toastStore.error(e instanceof Error ? e.message : 'Failed to update rule');
    } finally {
      movingId = null;
    }
  }

  async function deleteOne(rule: SigmaRuleListItem) {
    const org = $currentOrganization;
    if (!org) return;
    try {
      await sigmaAPI.deleteRule(rule.id, org.id, true);
      toastStore.success('Rule deleted');
      await load();
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Failed to delete rule');
      throw e;
    }
  }

  const count = (n: number) => `${n.toLocaleString('en-US')} ${n === 1 ? 'rule' : 'rules'}`;

  async function bulk(to: SigmaRuleState | 'delete') {
    const org = $currentOrganization;
    if (!org || selected.length === 0) return;
    const chosen = allMatching ? allMatching.rules.map((r) => r.id) : selected;
    // Only the rules that will change can be put back, each in the state it had.
    const known = allMatching ? allMatching.rules : rules.filter((r) => selected.includes(r.id));
    const before = to === 'delete' ? [] : undoGroups(known, to);
    try {
      const res =
        to === 'delete'
          ? await sigmaAPI.bulk(org.id, chosen, 'delete')
          : await sigmaAPI.bulk(org.id, chosen, 'set_state', to);
      const refused = res.unsupported?.length ?? 0;
      const kept = res.fromRepository?.length ?? 0;
      const message =
        (to === 'delete' ? `${count(res.affected)} deleted` : `${count(res.affected)} moved to ${stateLabel(to)}`) +
        (refused > 0 ? `. ${count(refused)} not supported and left as they were.` : '') +
        (kept > 0 ? `. ${count(kept)} still in a repository and not deleted: turn them off instead.` : '');
      if (before.length > 0 && res.affected > 0) {
        toastStore.successWithAction(message, { label: 'Undo', onClick: () => undo(org.id, before) }, 10_000);
      } else {
        toastStore.success(message);
      }
      clearSelection();
      await load();
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Bulk action failed');
      throw e;
    }
  }

  async function undo(organizationId: string, groups: ReturnType<typeof undoGroups>) {
    let affected = 0;
    try {
      for (const { state, ids } of groups) affected += (await sigmaAPI.bulk(organizationId, ids, 'set_state', state)).affected;
      toastStore.success(`${count(affected)} put back`);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not undo');
    }
    await load();
  }

  function clearFilters() {
    onFiltersChange(EMPTY_RULE_FILTERS);
  }

  function goToPage(next: number) {
    setParams({ page: next > 1 ? String(next) : null });
  }
</script>

<svelte:head>
  <title>Detection rules - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <PageHeader
    title="Detection rules"
    description="Manage security detection rules. Import from SigmaHQ, add your own or install detection packs."
    appliesTo="organization"
  >
    {#snippet actions()}
      <RefreshControl refresh={autoRefresh} busy={loading} disabled={!$currentOrganization} />
      <Button variant="outline" class="max-md:flex-1" disabled={exporting || total === 0} onclick={exportCsv}>
        Export CSV
      </Button>
      <Button variant="outline" class="max-md:flex-1" href="/dashboard/security/rules/sources">
        Rule sources
      </Button>
      <Button variant="outline" class="max-md:flex-1" href="/dashboard/security/rules/sync-results">
        Sync results
      </Button>
      {#if canManage}
        <Button variant="outline" class="max-md:flex-1" onclick={() => (showImport = true)}>
          <FileUp aria-hidden="true" />
          Import rule
        </Button>
      {/if}
      <Button variant="outline" class="max-md:flex-1" onclick={() => (showPacks = true)}>
        <Package aria-hidden="true" />
        Detection packs
      </Button>
      {#if canManage}
        <Button class="max-md:w-full" onclick={() => (showSync = true)}>
          <Download aria-hidden="true" />
          Sync from SigmaHQ
        </Button>
      {/if}
    {/snippet}
  </PageHeader>

  {#each waitingSources as source (source.id)}
    <p role="status" class="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/50 bg-warning/10 px-3 py-2 text-sm">
      <span>Rule changes from {source.name} wait for a decision. Nothing has changed yet.</span>
      <a class="font-medium underline underline-offset-2" href="/dashboard/security/rules/sources/changes?source={source.id}&run={source.run}">
        {canManage ? 'Review changes' : 'See changes'}
      </a>
    </p>
  {/each}

  {#if error}
    <EmptyState variant="error" title="Could not load detection rules" description={error}>
      {#snippet actions()}
        <Button variant="outline" onclick={() => load()}>Retry</Button>
      {/snippet}
    </EmptyState>
  {:else if !loading && total === 0 && !filtersActive}
    <EmptyState
      variant="setup"
      title="No detection rules yet"
      description="Import Sigma rules to find security threats in your logs"
    >
      {#snippet actions()}
        {#if canManage}
          <Button variant="outline" onclick={() => (showImport = true)}>Import rule</Button>
        {/if}
        <Button variant="outline" onclick={() => (showPacks = true)}>Browse detection packs</Button>
        {#if canManage}
          <Button onclick={() => (showSync = true)}>Sync from SigmaHQ</Button>
        {/if}
      {/snippet}
    </EmptyState>
  {:else}
    <div class="space-y-4">
      {#if $currentOrganization}
        <RuleViews
          organizationId={$currentOrganization.id}
          {filters}
          onChoose={onFiltersChange}
          {hidden}
          onColumns={(next) => {
            hidden = next;
            storeHiddenColumns(next);
          }}
        />
      {/if}
      <RuleFilters value={filters} onChange={onFiltersChange} {projects} />

      <p class="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground">
        <span>"Can it match" compares each rule with your logs of the last 7 days, once a day.</span>
        {#if canManage}
          <Button variant="link" class="h-auto p-0" disabled={rechecking} onclick={recheck}>Check again now</Button>
        {:else}
          <span>Only owners and admins can change rules.</span>
        {/if}
      </p>

      {#if canManage && selected.length > 0}
        <div
          class="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/50 px-3 py-2"
          role="region"
          aria-label="Bulk actions"
        >
          <span class="text-sm max-md:basis-full" role="status">
            {selectedCount.toLocaleString('en-US')} selected
            {#if allMatching?.truncated}
              (the first {selectedCount.toLocaleString('en-US')} that match)
            {/if}
          </span>
          {#if !allMatching && pageSelected && total > rules.length}
            <Button size="sm" variant="link" class="max-md:basis-full" disabled={selectingAll} onclick={selectAll}>
              Select all {total.toLocaleString('en-US')} matching rules
            </Button>
          {/if}
          <Button size="sm" variant="outline" class="max-md:h-11 max-md:flex-1" onclick={bulkProduction}>To production</Button>
          <Button size="sm" variant="outline" class="max-md:h-11 max-md:flex-1" onclick={() => bulk('test').catch(() => {})}>To test</Button>
          <Button size="sm" variant="outline" class="max-md:h-11 max-md:flex-1" onclick={() => bulk('off').catch(() => {})}>Turn off</Button>
          <Button size="sm" variant="destructive" class="max-md:h-11 max-md:flex-1" onclick={() => (showBulkDelete = true)}>Delete</Button>
          <Button size="sm" variant="ghost" class="max-md:h-11 max-md:basis-full" onclick={clearSelection}>Clear selection</Button>
        </div>
      {/if}

      {#if !loading && rules.length === 0}
        <EmptyState
          variant="no-results"
          title="No rules match these filters"
          description="Try a different search or remove a filter"
        >
          {#snippet actions()}
            <Button variant="outline" onclick={clearFilters}>Clear filters</Button>
          {/snippet}
        </EmptyState>
      {:else}
        <SigmaRulesTable
          {hidden}
          {rules}
          {loading}
          bind:selected
          bind:sort={tableSort}
          {movingId}
          {packNames}
          {canManage}
          onState={chooseState}
          onEditDestinations={canManage
            ? (rule) => {
                channelsRule = rule;
                showChannels = true;
              }
            : undefined}
          onDelete={canManage ? deleteOne : undefined}
        />
        <Pagination page={pageNumber} pageSize={PAGE_SIZE} {total} onPageChange={goToPage} />
      {/if}
    </div>
  {/if}
</div>

{#if $currentOrganization}
  <ImportRuleDialog
    bind:open={showImport}
    organizationId={$currentOrganization.id}
    onImported={(id) => goto(`/dashboard/security/rules/${id}`)}
  />

  <SigmaSyncDialog
    bind:open={showSync}
    organizationId={$currentOrganization.id}
    onSuccess={() => load()}
  />

  <DetectionPacksGalleryDialog
    bind:open={showPacks}
    organizationId={$currentOrganization.id}
    categories={['security']}
    {canManage}
    onSuccess={() => load()}
  />

  <EditSigmaChannelsDialog
    bind:open={showChannels}
    rule={channelsRule as unknown as SigmaRule | null}
    onSuccess={() => load()}
  />
{/if}

{#if $currentOrganization && canManage}
  <PromoteRulesDialog
    bind:open={showPromote}
    organizationId={$currentOrganization.id}
    ids={promotion.ids}
    others={promotion.others}
    cannotMatch={promotion.cannotMatch}
    cannotMatchReason={promotion.reason}
    onConfirm={promote}
    onCancel={cancelPromotion}
  />
{/if}

<ConfirmDialog
  bind:open={showBulkDelete}
  title="Delete rules"
  description="Delete {selectedCount.toLocaleString('en-US')} selected {selectedCount === 1
    ? 'rule'
    : 'rules'}? Their exceptions are removed too. This cannot be undone."
  confirmLabel="Delete rules"
  onConfirm={() => bulk('delete')}
/>
