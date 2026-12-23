<!--
  Which services a log volume detector watches. Each one is tried on its own
  past before it can be chosen; only the steady ones are recommended.
-->
<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { untrack } from 'svelte';
  import {
    detectorsAPI,
    type ListedService,
    type Sensitivity,
    type ServicePreview,
    type VolumeConfig,
    type WatchedService,
  } from '$lib/api/detectors';
  import { alertsAPI, type AlertRule } from '$lib/api/alerts';
  import { viewerTimeZone } from '$lib/utils/day-buckets';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { SelectField } from '$lib/components/ui/select';
  import Pagination from '$lib/components/app/Pagination.svelte';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
  import Hourglass from '@lucide/svelte/icons/hourglass';
  import { SENSITIVITY_TEXT, silenceCondition } from './detector-text';

  interface Props {
    organizationId: string;
    initial?: VolumeConfig;
    /** The initial services are already watched, so they need no new trial. */
    trusted?: boolean;
    config: VolumeConfig | null;
    /** Whether every chosen service has been tried with these settings. */
    tried: boolean;
    trying?: boolean;
  }

  let { organizationId, initial, trusted = false, config = $bindable(null), tried = $bindable(false), trying = $bindable(false) }: Props = $props();

  const uid = $props.id();
  const PAGE_SIZE = 50;
  const MAX_SERVICES = 500;
  const keyOf = (s: WatchedService) => `${s.projectId} ${s.service}`;

  const start = untrack(() => initial);
  let sensitivity = $state<Sensitivity>(start?.sensitivity ?? 'medium');
  let timezone = $state(start?.timezone ?? viewerTimeZone());
  let selected = $state<Record<string, WatchedService>>(
    Object.fromEntries((start?.services ?? []).map((s) => [keyOf(s), s])),
  );
  /** Results by settings, then by service. */
  let results = $state<Record<string, Record<string, ServicePreview>>>({});
  let listed = $state<ListedService[]>([]);
  let batch = $state(25);
  let loading = $state(true);
  let error = $state('');
  let search = $state('');
  let pageNumber = $state(1);

  $effect(() => {
    const org = organizationId;
    loading = true;
    detectorsAPI
      .services(org)
      .then((res) => {
        listed = res.services;
        batch = res.previewBatch;
      })
      .catch((e) => (error = e instanceof Error ? e.message : 'Could not list the services'))
      .finally(() => (loading = false));
  });

  // Alerts that already watch how fast a service writes: they and the detector
  // may both tell of the same change.
  let rateAlerts = $state<AlertRule[]>([]);
  let alertsFailed = $state(false);
  $effect(() => {
    const org = organizationId;
    rateAlerts = [];
    alertsFailed = false;
    alertsAPI
      .getAlertRules(org, { enabledOnly: true })
      .then((res) => (rateAlerts = res.alertRules.filter((a) => a.enabled && a.alertType === 'rate_of_change')))
      .catch(() => (alertsFailed = true));
  });
  const alertsOn = (s: WatchedService) =>
    rateAlerts.filter(
      (a) => (!a.projectId || a.projectId === s.projectId) && (!a.service || a.service === 'unknown' || a.service === s.service),
    );
  const heartbeatHref = (s: WatchedService) =>
    `/dashboard/uptime?${new URLSearchParams({ create: '1', type: 'log_heartbeat', service: s.service, project: s.projectId })}`;

  const settingsKey = $derived(`${sensitivity} ${timezone.trim()}`);
  const current = $derived(results[settingsKey] ?? {});
  const chosen = $derived(Object.values(selected));
  const unchanged = $derived(
    trusted && !!start && start.sensitivity === sensitivity && start.timezone === timezone.trim(),
  );
  const alreadyWatched = new Set((start?.services ?? []).map(keyOf));
  const untried = $derived(
    chosen.filter((s) => !current[keyOf(s)] && !(unchanged && alreadyWatched.has(keyOf(s)))),
  );

  $effect(() => {
    const ok = chosen.length > 0 && chosen.length <= MAX_SERVICES && timezone.trim() !== '';
    config = ok ? { services: chosen, timezone: timezone.trim(), sensitivity } : null;
    tried = ok && untried.length === 0;
  });

  /** Chosen services that wrote nothing lately stay on the list, so that they can be taken off. */
  const rows = $derived.by(() => {
    const known = new Set(listed.map(keyOf));
    const quiet = chosen
      .filter((s) => !known.has(keyOf(s)))
      .map((s) => ({ ...s, projectName: 'No logs in the last 14 days' }));
    return [...quiet, ...listed];
  });
  const filtered = $derived.by(() => {
    const q = search.trim().toLowerCase();
    return q ? rows.filter((s) => `${s.service} ${s.projectName}`.toLowerCase().includes(q)) : rows;
  });
  const shown = $derived(filtered.slice((pageNumber - 1) * PAGE_SIZE, pageNumber * PAGE_SIZE));
  $effect(() => {
    search;
    untrack(() => (pageNumber = 1));
  });

  /** Chosen services without a result come first. */
  const next = $derived(
    [...untried, ...filtered.filter((s) => !current[keyOf(s)] && !selected[keyOf(s)])].slice(0, batch),
  );
  const recommended = $derived(listed.filter((s) => current[keyOf(s)]?.recommended));

  async function tryServices(services: WatchedService[]) {
    if (!services.length) return;
    const asked = settingsKey;
    trying = true;
    error = '';
    try {
      const res = await detectorsAPI.preview<{ services: ServicePreview[]; remaining: number }>(
        organizationId,
        'log_volume',
        null,
        {
          services: services.map(({ projectId, service }) => ({ projectId, service })),
          timezone: timezone.trim(),
          sensitivity,
        },
      );
      results[asked] = { ...results[asked], ...Object.fromEntries(res.services.map((r) => [keyOf(r), r])) };
    } catch (e) {
      error = e instanceof Error ? e.message : 'The trial failed';
    } finally {
      trying = false;
    }
  }

  /** Tries the chosen services that have no result yet, for a button outside. */
  export const trial = () => tryServices(untried.slice(0, batch));

  function choose(service: WatchedService, on: boolean) {
    const next = { ...selected };
    if (on) next[keyOf(service)] = { projectId: service.projectId, service: service.service };
    else delete next[keyOf(service)];
    selected = next;
  }

  function chooseRecommended() {
    const next = { ...selected };
    for (const s of recommended) {
      if (Object.keys(next).length >= MAX_SERVICES) break;
      next[keyOf(s)] = { projectId: s.projectId, service: s.service };
    }
    selected = next;
  }

  const n = (v: number) => v.toLocaleString('en-US');
  const alertsIn = (r: ServicePreview) =>
    `would have given ${n(r.alerts)} ${r.alerts === 1 ? 'alert' : 'alerts'} in ${n(r.historyDays)} days`;
  const SILENCE = {
    told: 'A silence would be noticed.',
    partly: 'A silence would be noticed only at some hours.',
    not_told: 'A silence would not be noticed.',
  };
</script>

<div class="space-y-4">
  <div class="grid gap-3 md:grid-cols-2">
    <div class="space-y-1">
      <Label for="{uid}-sensitivity">Sensitivity</Label>
      <SelectField
        id="{uid}-sensitivity"
        class="w-full"
        bind:value={sensitivity}
        options={[
          { value: 'low', label: 'Low' },
          { value: 'medium', label: 'Medium' },
          { value: 'high', label: 'High' },
        ]}
      />
      <p class="text-sm text-muted-foreground">{SENSITIVITY_TEXT[sensitivity]}</p>
    </div>
    <div class="space-y-1">
      <Label for="{uid}-zone">Time zone</Label>
      <Input id="{uid}-zone" bind:value={timezone} />
      <p class="text-sm text-muted-foreground">Monday at 9 is compared with other Mondays at 9 in this zone.</p>
    </div>
  </div>

  <p class="text-sm text-muted-foreground">{silenceCondition(sensitivity)}</p>

  {#if error}
    <p role="alert" class="text-sm text-destructive-text">{error}</p>
  {/if}

  {#if alertsFailed}
    <p class="text-sm text-muted-foreground">
      Could not check which services already have a "rate of change" alert.
    </p>
  {/if}

  {#if loading}
    <p role="status" class="text-sm text-muted-foreground">Listing the services...</p>
  {:else if rows.length === 0}
    <p role="status" class="text-sm">No service has written logs in the last 14 days, so there is nothing to watch yet.</p>
  {:else}
    <div class="flex flex-wrap items-center gap-2">
      <div class="relative w-full md:w-64"><Input {@attach !initial && shortcutKey(PAGE_KEYS.search, 'Search services')} aria-label="Search services" placeholder="Search services" bind:value={search} /></div>
      <Button type="button" variant="outline" disabled={trying || next.length === 0 || !timezone.trim()} onclick={() => tryServices(next)}>
        {trying ? 'Trying...' : `Try the next ${n(next.length)} on their past`}
      </Button>
      {#if recommended.length > 0}
        <Button type="button" variant="outline" onclick={chooseRecommended}>
          Choose the {n(recommended.length)} recommended
        </Button>
      {/if}
    </div>
    <p role="status" class="text-sm">
      {n(chosen.length)} of {n(rows.length)} services chosen.
      {#if untried.length > 0}{n(untried.length)} of them not tried with these settings.{/if}
      {#if chosen.length > MAX_SERVICES}At most {n(MAX_SERVICES)} can be watched.{/if}
    </p>
    <ul class="divide-y divide-border rounded-md border border-border" aria-label="Services">
      {#each shown as s (keyOf(s))}
        {@const result = current[keyOf(s)]}
        <li class="flex flex-wrap items-center gap-3 px-3 py-2 text-sm">
          <Checkbox
            aria-label="Watch {s.service} of {s.projectName}"
            checked={!!selected[keyOf(s)]}
            disabled={!result && !selected[keyOf(s)]}
            onCheckedChange={(v) => choose(s, v === true)}
          />
          <span class="min-w-0 basis-48">
            <span class="break-all font-medium">{s.service}</span>
            <span class="block text-muted-foreground">{s.projectName}</span>
          </span>
          <span class="flex min-w-0 flex-1 basis-60 items-start gap-2">
            {#if !result}
              <span class="text-muted-foreground">Not tried yet</span>
            {:else if result.reason === 'steady'}
              <CircleCheck class="mt-0.5 size-4 shrink-0 text-success-text" aria-hidden="true" />
              <span>Recommended: steady, {alertsIn(result)}. {SILENCE[result.silence]}</span>
            {:else if result.reason === 'too_irregular'}
              <TriangleAlert class="mt-0.5 size-4 shrink-0 text-warning-text" aria-hidden="true" />
              <span>Too irregular: {alertsIn(result)}. You can still choose it.</span>
            {:else}
              <Hourglass class="mt-0.5 size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span>Not enough history: {n(result.historyDays)} of 14 days. If chosen it waits until there is enough.</span>
            {/if}
          </span>
          {#if alertsOn(s).length > 0}
            <p class="basis-full pl-7 text-muted-foreground">
              This service already has a "rate of change" alert ({alertsOn(s).map((a) => a.name).join(', ')}), so a change
              may be told twice. <a class="text-primary-text underline underline-offset-2" href="/dashboard/alerts" target="_blank" rel="noopener">Open alerts</a>
            </p>
          {/if}
          {#if result?.enough && result.silence !== 'told'}
            <p class="basis-full pl-7 text-muted-foreground">
              It writes only at some hours, or very little. For a job that has to run, a log heartbeat monitor tells you
              when it does not.
              <a class="text-primary-text underline underline-offset-2" href={heartbeatHref(s)} target="_blank" rel="noopener">
                Create a log heartbeat monitor for {s.service}
              </a>
            </p>
          {/if}
          {#if !result}
            <Button type="button" variant="ghost" size="sm" disabled={trying} aria-label="Try {s.service} of {s.projectName}" onclick={() => tryServices([s])}>
              Try
            </Button>
          {/if}
        </li>
      {/each}
    </ul>
    {#if filtered.length === 0}
      <p class="text-sm text-muted-foreground">No service matches this search.</p>
    {/if}
    <Pagination page={pageNumber} pageSize={PAGE_SIZE} total={filtered.length} onPageChange={(p) => (pageNumber = p)} />
  {/if}
</div>
