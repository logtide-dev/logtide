<script lang="ts">
    import { formatDay } from '$lib/utils/day-buckets';
  import { onMount, onDestroy } from 'svelte';
  import { browser } from '$app/environment';
  import { goto } from '$app/navigation';
  import { organizationStore } from '$lib/stores/organization';
  import { getUsage, getUsageBreakdown, getStorageUsage, getCapabilityUsage, type UsageRecord, type UsageBreakdown, type StorageUsageResponse, type CapabilityUsage } from '$lib/api/usage';
  import {
    Card,
    CardContent,
    CardHeader,
    CardTitle,
    CardDescription,
  } from '$lib/components/ui/card';
  import {
    Table,
    TableBody,
    TableCell,
    TableHead,
    TableHeader,
    TableRow,
  } from '$lib/components/ui/table';
  import { Button } from '$lib/components/ui/button';
  import ListFrame from '$lib/components/app/ListFrame.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import LoadError from '$lib/components/pipelines/LoadError.svelte';
  import TimeRangeButtons from '$lib/components/TimeRangeButtons.svelte';
  import Spinner from '$lib/components/Spinner.svelte';
  import Skeleton from '$lib/components/ui/skeleton/skeleton.svelte';
  import QuotaStateBadge from '$lib/components/QuotaStateBadge.svelte';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import { CAPABILITY_LABELS, nextQuotaReset, isMonthlyQuota } from '$lib/utils/quota';
  import { authAPI } from '$lib/api/auth';
  import { extensionUpgradeTarget } from '$lib/extensions/registry';
  import { organizationsAPI } from '$lib/api/organizations';
  import { canShowUpgradeCta, anyCapabilityAtLimit } from '$lib/utils/upgrade-cta';
  import type { OrganizationWithRole } from '@logtide/shared';
  import BarChart3 from '@lucide/svelte/icons/bar-chart-3';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Gauge from '@lucide/svelte/icons/gauge';
  import { visibleCapabilities, formatBytes, capPercent, capBarColor } from '$lib/utils/usage-capabilities';

  // TODO(#214): entitlements/limits editor goes here once feature #214 backend is shipped

  const RANGES = [
    { label: 'Last 7 days', days: 7 },
    { label: 'Last 30 days', days: 30 },
    { label: 'Last 90 days', days: 90 },
  ] as const;

  type RangeDays = (typeof RANGES)[number]['days'];

  let currentOrg = $state<OrganizationWithRole | null>(null);
  let selectedDays = $state<RangeDays>(30);

  // True until the first answer, so no zeros or empty texts show before it.
  let loading = $state(true);
  let error = $state('');

  // Raw API data per groupBy
  let byDayEvents = $state<UsageRecord[]>([]);
  let byDayBytes = $state<UsageRecord[]>([]);
  let breakdown = $state<UsageBreakdown | null>(null);
  let storage = $state<StorageUsageResponse | null>(null);
  let capabilities = $state<CapabilityUsage[]>([]);
  let storageFailed = $state(false);
  let capabilitiesFailed = $state(false);

  let lastLoadedOrgId = $state<string | null>(null);
  let lastLoadedDays = $state<number | null>(null);

  let upgradeEnabled = $state(false);
  // Set when an extension provides its own upgrade / billing page.
  let upgradeTarget = $state<{ href: string } | null>(null);
  let handoffBusy = $state<'upgrade' | 'manage' | null>(null);
  let handoffError = $state('');

  onMount(async () => {
    try {
      const cfg = await authAPI.getAuthConfig();
      upgradeEnabled = cfg.upgradeEnabled === true;
      upgradeTarget = extensionUpgradeTarget(cfg);
    } catch {
      upgradeEnabled = false;
      upgradeTarget = null;
    }
  });

  let showUpgradeCta = $derived(canShowUpgradeCta(upgradeEnabled || upgradeTarget !== null, currentOrg?.role));
  let atLimit = $derived(anyCapabilityAtLimit(capabilities));

  async function startHandoff(intent: 'upgrade' | 'manage') {
    if (!currentOrg || handoffBusy) return;
    if (upgradeTarget) {
      void goto(upgradeTarget.href);
      return;
    }
    handoffBusy = intent;
    handoffError = '';
    try {
      const { url } = await organizationsAPI.createUpgradeHandoff(currentOrg.id, intent);
      window.location.assign(url);
    } catch (e) {
      handoffError = e instanceof Error ? e.message : 'Could not open billing';
      handoffBusy = null;
    }
  }

  const unsubOrg = organizationStore.subscribe((state) => {
    currentOrg = state.currentOrganization;
  });

  onDestroy(() => {
    unsubOrg();
  });

  $effect(() => {
    if (
      browser &&
      currentOrg &&
      (currentOrg.id !== lastLoadedOrgId || selectedDays !== lastLoadedDays)
    ) {
      lastLoadedOrgId = currentOrg.id;
      lastLoadedDays = selectedDays;
      void load();
    }
  });

  async function load() {
    if (!currentOrg) return;
    loading = true;
    error = '';
    storage = null;
    storageFailed = false;
    capabilitiesFailed = false;
    try {
      const to = new Date().toISOString();
      const from = new Date(Date.now() - selectedDays * 86_400_000).toISOString();
      const orgId = currentOrg.id;

      const [dayEvt, dayByt, bd, stor, caps] = await Promise.all([
        getUsage({ organizationId: orgId, from, to, groupBy: 'day', type: 'logs.ingested.events' }),
        getUsage({ organizationId: orgId, from, to, groupBy: 'day', type: 'logs.ingested.bytes' }),
        getUsageBreakdown({ organizationId: orgId, from, to }),
        getStorageUsage({ organizationId: orgId, from, to }).catch(() => {
          storageFailed = true;
          return null;
        }),
        getCapabilityUsage(orgId).catch(() => {
          capabilitiesFailed = true;
          return { capabilities: [] };
        }),
      ]);

      byDayEvents = dayEvt.usage;
      byDayBytes = dayByt.usage;
      breakdown = bd.breakdown;
      storage = stor;
      capabilities = caps.capabilities;
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not load usage data';
    } finally {
      loading = false;
    }
  }

  // Totals
  let totalEvents = $derived(byDayEvents.reduce((s, r) => s + r.quantity, 0));
  let totalBytes = $derived(byDayBytes.reduce((s, r) => s + r.quantity, 0));

  // By-day table: merge events + bytes into one row per date
  interface DayRow {
    date: string;
    events: number;
    bytes: number;
  }

  let dailyRows = $derived.by<DayRow[]>(() => {
    const map = new Map<string, DayRow>();
    for (const r of byDayEvents) {
      const d = r.bucket ?? '';
      if (!map.has(d)) map.set(d, { date: d, events: 0, bytes: 0 });
      map.get(d)!.events += r.quantity;
    }
    for (const r of byDayBytes) {
      const d = r.bucket ?? '';
      if (!map.has(d)) map.set(d, { date: d, events: 0, bytes: 0 });
      map.get(d)!.bytes += r.quantity;
    }
    return [...map.values()].sort((a, b) => b.date.localeCompare(a.date));
  });

  function formatCount(n: number): string {
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
    return n.toLocaleString('en-US');
  }

  function formatDate(iso: string): string {
    if (!iso) return '';
    // A UTC calendar day: in the display zone it could read as the day before.
    return formatDay(iso, 'UTC');
  }

  function formatTypeQty(type: string, qty: number): string {
    return type.endsWith('.bytes') ? formatBytes(qty) : formatCount(qty);
  }

  // Friendly labels + unit per measurable capability live in $lib/utils/quota.
  // Bytes-kind caps format as bytes; everything else as a count.
  const CAP_META = CAPABILITY_LABELS;

  function capLabel(c: CapabilityUsage): string {
    return CAP_META[c.capability]?.label ?? c.capability;
  }

  function capFormat(c: CapabilityUsage, n: number): string {
    return CAP_META[c.capability]?.unit === 'bytes' ? formatBytes(n) : formatCount(n);
  }

  // Limited first, unlimited after; null quotas hidden when the combined
  // telemetry quota is capped (see visibleCapabilities).
  let sortedCapabilities = $derived(visibleCapabilities(capabilities));

  let hasAnyLimit = $derived(capabilities.some((c) => c.limit !== null));

  // Self-hosted instances without billing or an upgrade link have no plans,
  // so the word "plan" is only used when one of the two is enabled.
  let hasPlans = $derived(upgradeEnabled || upgradeTarget !== null);
  let limitsTitle = $derived(hasAnyLimit && hasPlans ? 'Plan limits' : 'Limits');
  let resetsAt = $derived(nextQuotaReset());
</script>

{#snippet statSkeleton()}
  <!-- Same height as the figure and the line under it. -->
  <Skeleton height="2rem" width="6rem" />
  <Skeleton height="1rem" width="8rem" class="mt-1" />
{/snippet}

<svelte:head>
  <title>Usage - LogTide</title>
</svelte:head>

<PageHeader
  title="Usage"
  appliesTo="organization"
  description="Ingestion volume, storage and limits for this organization. Usage, billing and quotas are counted by UTC day."
/>

<div class="space-y-6">
  <!-- Range selector and actions -->
  <div class="flex items-center justify-between flex-wrap gap-3">
    <TimeRangeButtons
      options={RANGES.map((r) => ({ value: String(r.days), label: r.label }))}
      value={String(selectedDays)}
      onChange={(v) => { selectedDays = parseInt(v, 10) as RangeDays; }}
    />
    <div class="flex items-center gap-2">
      {#if showUpgradeCta}
        <Button
          variant="outline"
          size="sm"
          onclick={() => startHandoff('manage')}
          disabled={handoffBusy !== null}
        >
          Manage billing
        </Button>
        <Button
          variant={atLimit ? 'default' : 'outline'}
          size="sm"
          onclick={() => startHandoff('upgrade')}
          disabled={handoffBusy !== null}
        >
          Upgrade
        </Button>
      {/if}
      <Button variant="outline" size="sm" onclick={() => load()} disabled={loading}>
        <RotateCcw class="h-4 w-4 mr-1.5 {loading ? 'animate-spin' : ''}" />
        Refresh
      </Button>
    </div>
  </div>

  {#if handoffError}
    <p class="text-sm text-destructive-text">{handoffError}</p>
  {/if}

  {#if error}
    <EmptyState variant="error" title="Could not load usage" description={error}>
      {#snippet actions()}
        <Button variant="outline" size="sm" onclick={load}>Retry</Button>
      {/snippet}
    </EmptyState>
  {:else}

  <!-- Summary cards -->
  <div class="grid grid-cols-1 sm:grid-cols-3 gap-4">
    <Card>
      <CardHeader class="flex flex-row items-center justify-between space-y-0 pb-2">
        <CardTitle class="text-sm font-medium">Events ingested</CardTitle>
        <BarChart3 class="h-4 w-4 text-muted-foreground" />
      </CardHeader>
      <CardContent>
        {#if loading}
          {@render statSkeleton()}
        {:else}
          <div class="text-2xl font-bold">{formatCount(totalEvents)}</div>
          <p class="text-xs text-muted-foreground mt-1">
            {RANGES.find((r) => r.days === selectedDays)?.label ?? ''}
          </p>
        {/if}
      </CardContent>
    </Card>

    <Card>
      <CardHeader class="flex flex-row items-center justify-between space-y-0 pb-2">
        <CardTitle class="text-sm font-medium">Log bytes ingested</CardTitle>
        <BarChart3 class="h-4 w-4 text-muted-foreground" />
      </CardHeader>
      <CardContent>
        {#if loading}
          {@render statSkeleton()}
        {:else}
          <div class="text-2xl font-bold">{formatBytes(totalBytes)}</div>
          <p class="text-xs text-muted-foreground mt-1">
            {RANGES.find((r) => r.days === selectedDays)?.label ?? ''}
          </p>
        {/if}
      </CardContent>
    </Card>

    <Card>
      <CardHeader class="flex flex-row items-center justify-between space-y-0 pb-2">
        <CardTitle class="text-sm font-medium">Current storage (estimated)</CardTitle>
        <BarChart3 class="h-4 w-4 text-muted-foreground" />
      </CardHeader>
      <CardContent>
        {#if loading}
          {@render statSkeleton()}
        {:else}
          <div class="text-2xl font-bold">{storage ? formatBytes(storage.current) : '-'}</div>
          <p class="text-xs text-muted-foreground mt-1">
            Logical bytes within retention · daily snapshot
          </p>
        {/if}
      </CardContent>
    </Card>
  </div>

  <!-- Capability usage vs plan limits -->
  <Card>
    <CardHeader class="pb-3">
      <CardTitle class="text-base flex items-center gap-2">
        <Gauge class="h-4 w-4 text-muted-foreground" />
        {limitsTitle}
      </CardTitle>
      <CardDescription>
        Current usage against your organization's configured limits
      </CardDescription>
    </CardHeader>
    <CardContent>
      {#if loading}
        <!-- Taller than the screen is better than shorter: what follows must not jump. -->
        <div class="grid grid-cols-1 gap-x-8 gap-y-4 sm:grid-cols-2" aria-busy="true" data-testid="limits-skeleton">
          <span class="sr-only">Loading limits</span>
          {#each Array(20) as _, i (i)}
            <Skeleton height="2.625rem" />
          {/each}
        </div>
      {:else if capabilitiesFailed}
        <LoadError message="Could not load limits" onRetry={load} />
      {:else if capabilities.length === 0}
        <div class="py-10 text-center">
          <Gauge class="mx-auto h-10 w-10 text-muted-foreground/40" />
          <p class="mt-3 text-sm text-muted-foreground">No capability data available.</p>
        </div>
      {:else}
        {#if !hasAnyLimit}
          <p class="mb-4 text-sm text-muted-foreground">
            This instance has no limits.
          </p>
        {/if}
        <div class="grid grid-cols-1 gap-x-8 gap-y-4 sm:grid-cols-2">
          {#each sortedCapabilities as cap (cap.capability)}
            {@const pct = capPercent(cap)}
            <div class="space-y-1.5">
              <div class="flex items-center justify-between gap-2 text-sm">
                <span class="min-w-0 font-medium truncate" title={cap.description}>{capLabel(cap)} <QuotaStateBadge state={cap.state} resetsAt={isMonthlyQuota(cap) ? resetsAt : null} /></span>
                <span class="text-muted-foreground whitespace-nowrap">
                  {capFormat(cap, cap.current)} / {cap.limit === null ? '∞' : capFormat(cap, cap.limit)}
                  {#if pct !== null}
                    <span class="ml-1 font-semibold text-foreground">({pct}%)</span>
                  {/if}
                </span>
              </div>
              {#if pct !== null}
                <div class="h-2 w-full overflow-hidden rounded-full bg-muted">
                  <div
                    class="h-full rounded-full transition-all {capBarColor(pct)}"
                    style="width: {Math.min(100, pct)}%"
                  ></div>
                </div>
              {:else}
                <p class="text-xs text-muted-foreground">Unlimited</p>
              {/if}
            </div>
          {/each}
        </div>
      {/if}
    </CardContent>
  </Card>

  <!-- Storage trend -->
  <Card>
    <CardHeader class="pb-3">
      <CardTitle class="text-base">Storage trend (estimated)</CardTitle>
      <CardDescription>Daily storage snapshot within retention window</CardDescription>
    </CardHeader>
    <CardContent class="p-0">
      {#if loading}
        <div class="flex justify-center py-10">
          <Spinner />
        </div>
      {:else if storageFailed}
        <div class="p-6"><LoadError message="Could not load storage usage" onRetry={load} /></div>
      {:else if !storage || storage.series.length === 0}
        <div class="py-12 text-center">
          <BarChart3 class="mx-auto h-10 w-10 text-muted-foreground/40" />
          <p class="mt-3 text-sm text-muted-foreground">No storage data for this period.</p>
        </div>
      {:else}
        <div class="px-3 pb-3"><ListFrame>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead class="text-right">Storage</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {#each [...storage.series].sort((a, b) => b.bucket.localeCompare(a.bucket)) as row (row.bucket)}
                <TableRow>
                  <TableCell class="text-sm">{formatDate(row.bucket)}</TableCell>
                  <TableCell class="text-right font-mono text-sm">{formatBytes(row.quantity)}</TableCell>
                </TableRow>
              {/each}
            </TableBody>
          </Table>
        </ListFrame></div>
      {/if}
    </CardContent>
  </Card>

  <!-- By event type (metering signal) -->
  <Card>
    <CardHeader class="pb-3">
      <CardTitle class="text-base">By event type</CardTitle>
      <CardDescription>Volume per ingested signal type</CardDescription>
    </CardHeader>
    <CardContent class="p-0">
      {#if loading}
        <div class="flex justify-center py-10"><Spinner /></div>
      {:else if !breakdown || breakdown.byType.length === 0}
        <div class="py-12 text-center">
          <BarChart3 class="mx-auto h-10 w-10 text-muted-foreground/40" />
          <p class="mt-3 text-sm text-muted-foreground">No data for this period.</p>
        </div>
      {:else}
        <div class="px-3 pb-3"><ListFrame>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Type</TableHead>
                <TableHead class="text-right">Quantity</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {#each breakdown.byType as row (row.type)}
                <TableRow>
                  <TableCell class="font-mono text-sm">{row.type}</TableCell>
                  <TableCell class="text-right font-mono text-sm">{formatTypeQty(row.type, row.quantity)}</TableCell>
                </TableRow>
              {/each}
            </TableBody>
          </Table>
        </ListFrame></div>
      {/if}
    </CardContent>
  </Card>

  <!-- Daily breakdown -->
  <Card>
    <CardHeader class="pb-3">
      <CardTitle class="text-base">Daily breakdown</CardTitle>
      <CardDescription>Ingestion per day for the selected range</CardDescription>
    </CardHeader>
    <CardContent class="p-0">
      {#if loading}
        <div class="flex justify-center py-10">
          <Spinner />
        </div>
      {:else if dailyRows.length === 0}
        <div class="py-12 text-center">
          <BarChart3 class="mx-auto h-10 w-10 text-muted-foreground/40" />
          <p class="mt-3 text-sm text-muted-foreground">No usage data for this period.</p>
        </div>
      {:else}
        <div class="px-3 pb-3"><ListFrame>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Date</TableHead>
                <TableHead class="text-right">Events</TableHead>
                <TableHead class="text-right">Bytes</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {#each dailyRows as row (row.date)}
                <TableRow>
                  <TableCell class="text-sm">{formatDate(row.date)}</TableCell>
                  <TableCell class="text-right font-mono text-sm">{formatCount(row.events)}</TableCell>
                  <TableCell class="text-right font-mono text-sm">{formatBytes(row.bytes)}</TableCell>
                </TableRow>
              {/each}
            </TableBody>
          </Table>
        </ListFrame></div>
      {/if}
    </CardContent>
  </Card>

  <!-- By project (with name) -->
  <Card>
    <CardHeader class="pb-3">
      <CardTitle class="text-base">Breakdown by project</CardTitle>
      <CardDescription>Ingestion totals per project for the selected range</CardDescription>
    </CardHeader>
    <CardContent class="p-0">
      {#if loading}
        <div class="flex justify-center py-10">
          <Spinner />
        </div>
      {:else if !breakdown || breakdown.byProject.length === 0}
        <div class="py-12 text-center">
          <BarChart3 class="mx-auto h-10 w-10 text-muted-foreground/40" />
          <p class="mt-3 text-sm text-muted-foreground">No project data for this period.</p>
        </div>
      {:else}
        <div class="px-3 pb-3"><ListFrame>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Project</TableHead>
                <TableHead class="text-right">Events</TableHead>
                <TableHead class="text-right">Bytes</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {#each breakdown.byProject as row (row.projectId)}
                <TableRow>
                  <TableCell class="text-sm">{row.projectName}</TableCell>
                  <TableCell class="text-right font-mono text-sm">{formatCount(row.events)}</TableCell>
                  <TableCell class="text-right font-mono text-sm">{formatBytes(row.bytes)}</TableCell>
                </TableRow>
              {/each}
            </TableBody>
          </Table>
        </ListFrame></div>
      {/if}
    </CardContent>
  </Card>

  <!-- By service / by level -->
  <div class="grid grid-cols-1 lg:grid-cols-2 gap-4">
    <Card>
      <CardHeader class="pb-3">
        <CardTitle class="text-base">By service</CardTitle>
        <CardDescription>Which services produced the logs</CardDescription>
      </CardHeader>
      <CardContent class="p-0">
        {#if loading}
          <div class="flex justify-center py-10"><Spinner /></div>
        {:else if !breakdown || breakdown.byService.length === 0}
          <div class="py-12 text-center">
            <p class="text-sm text-muted-foreground">No data for this period.</p>
          </div>
        {:else}
          <div class="px-3 pb-3"><ListFrame>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Service</TableHead>
                  <TableHead class="text-right">Events</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {#each breakdown.byService as row (row.value)}
                  <TableRow>
                    <TableCell class="text-sm">{row.value}</TableCell>
                    <TableCell class="text-right font-mono text-sm">{formatCount(row.count)}</TableCell>
                  </TableRow>
                {/each}
              </TableBody>
            </Table>
          </ListFrame></div>
        {/if}
      </CardContent>
    </Card>

    <Card>
      <CardHeader class="pb-3">
        <CardTitle class="text-base">By level</CardTitle>
        <CardDescription>Log level distribution</CardDescription>
      </CardHeader>
      <CardContent class="p-0">
        {#if loading}
          <div class="flex justify-center py-10"><Spinner /></div>
        {:else if !breakdown || breakdown.byLevel.length === 0}
          <div class="py-12 text-center">
            <p class="text-sm text-muted-foreground">No data for this period.</p>
          </div>
        {:else}
          <div class="px-3 pb-3"><ListFrame>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Level</TableHead>
                  <TableHead class="text-right">Events</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {#each breakdown.byLevel as row (row.value)}
                  <TableRow>
                    <TableCell class="text-sm capitalize">{row.value}</TableCell>
                    <TableCell class="text-right font-mono text-sm">{formatCount(row.count)}</TableCell>
                  </TableRow>
                {/each}
              </TableBody>
            </Table>
          </ListFrame></div>
        {/if}
      </CardContent>
    </Card>
  </div>
  {/if}
</div>
