<script lang="ts">
  import RefreshControl from '$lib/components/app/RefreshControl.svelte';
  import { createAutoRefresh } from '$lib/utils/auto-refresh.svelte';
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { onMount, untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { currentOrganization } from '$lib/stores/organization';
  import { scopeStore } from '$lib/stores/scope';
  import { layoutStore } from '$lib/stores/layout';
  import { monitoringStore, monitors, monitorsLoading, monitorsError } from '$lib/stores/monitoring';
  import { capabilitiesStore } from '$lib/stores/capabilities';
  import { isAtLimit, monitorLimitMessage, monitorUsagePlan } from '$lib/utils/limits';
  import { instanceUpgradeEnabled, loadUpgradeAvailability } from '$lib/utils/upgrade-availability';
  import UpgradeButton from '$lib/components/UpgradeButton.svelte';
  import { getCapabilityUsage } from '$lib/api/usage';
  import { Alert, AlertDescription } from '$lib/components/ui/alert';
  import Gauge from '@lucide/svelte/icons/gauge';
  import type { Monitor } from '$lib/api/monitoring';
  import { ProjectsAPI } from '$lib/api/projects';
  import { getAuthToken } from '$lib/utils/auth';
  import type { Project } from '@logtide/shared';
  import { explicitScopeIds, resolveScopeIds } from '$lib/utils/scope-ids';
  import { SelectField } from '$lib/components/ui/select';
  import Button from '$lib/components/ui/button/button.svelte';
  import { Badge } from '$lib/components/ui/badge';
  import * as Tabs from '$lib/components/ui/tabs';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import PageSkeleton from '$lib/components/app/PageSkeleton.svelte';
  import ScopeBar from '$lib/components/app/ScopeBar.svelte';
  import MonitorList from '$lib/components/monitoring/MonitorList.svelte';
  import MonitorForm from '$lib/components/monitoring/MonitorForm.svelte';
  import StatusUpdatesPanel from '$lib/components/monitoring/StatusUpdatesPanel.svelte';
  import MaintenancePanel from '$lib/components/monitoring/MaintenancePanel.svelte';
  import StatusPageSettings from '$lib/components/monitoring/StatusPageSettings.svelte';
  import { parseUptimeUrl, writeUptimeUrl, type UptimeTab } from '$lib/components/monitoring/uptime-url';
  import Activity from '@lucide/svelte/icons/activity';
  import Plus from '@lucide/svelte/icons/plus';
  import CalendarClock from '@lucide/svelte/icons/calendar-clock';
  import AlertTriangle from '@lucide/svelte/icons/alert-triangle';
  import Settings from '@lucide/svelte/icons/settings';

  const org = $derived($currentOrganization);
  const monitorList = $derived($monitors);
  const loading = $derived($monitorsLoading);
  const error = $derived($monitorsError);

  // monitors.max counts the whole organization, not the project in view, so both
  // numbers come from the usage API (like projects.max on the projects page).
  let monitorUsage = $state<{ current: number; limit: number | null }>({ current: 0, limit: null });
  const atMonitorLimit = $derived(isAtLimit(monitorUsage.current, monitorUsage.limit));
  const canManageOrg = $derived(org?.role === 'owner' || org?.role === 'admin');
  let upgradeAvailable = $state(false);
  onMount(() => {
    void loadUpgradeAvailability().then(() => (upgradeAvailable = instanceUpgradeEnabled()));
  });
  const monitorLimitNotice = $derived(
    monitorLimitMessage(monitorUsage.limit, canManageOrg, upgradeAvailable)
  );
  // The usage API is only worth its cost for an organization with a monitor limit.
  let usagePlan = $state(monitorUsagePlan(null));

  async function loadMonitorUsage(orgId: string) {
    try {
      const res = await getCapabilityUsage(orgId);
      if (untrack(() => org?.id) !== orgId) return;
      const cap = res?.capabilities?.find((c) => c.capability === 'monitors.max');
      monitorUsage = { current: cap?.current ?? 0, limit: cap?.limit ?? null };
    } catch {
      if (untrack(() => org?.id) === orgId) monitorUsage = { current: 0, limit: null };
    }
  }

  $effect(() => {
    const orgId = org?.id;
    if (!orgId) return;
    monitorUsage = { current: 0, limit: null };
    usagePlan = monitorUsagePlan(null);
    untrack(() => void loadCapabilities(orgId));
  });

  async function loadCapabilities(orgId: string) {
    await capabilitiesStore.load(orgId);
    if (untrack(() => org?.id) !== orgId) return;
    usagePlan = monitorUsagePlan(capabilitiesStore.limitOf('monitors.max', orgId));
    if (usagePlan.loadUsage) await loadMonitorUsage(orgId);
  }

  let projects = $state<Project[]>([]);
  let projectsLoaded = $state(false);
  let projectsError = $state<string | null>(null);
  let projectsAttempt = $state(0);
  const projectsAPI = new ProjectsAPI(getAuthToken);

  // The projects come from the shared scope, empty = every project. Until the
  // projects of this organization are loaded a stale id from another one is ignored.
  const scopeIds = $derived(projectsLoaded ? resolveScopeIds($scopeStore.projectIds, projects) : []);
  // Nothing selected = every project: the lists then send no projectId and the API covers the whole
  // organization (a list of every id would hit the API cap on a large one).
  const listIds = $derived(projectsLoaded ? explicitScopeIds($scopeStore.projectIds, projects) : []);
  const scopeAll = $derived(projectsLoaded && listIds.length === 0);
  const scopeKey = $derived(scopeIds.join(','));
  const listKey = $derived(scopeAll ? '' : listIds.join(','));
  const scopeProjects = $derived(projects.filter((p) => scopeIds.includes(p.id)));
  const hasScope = $derived(scopeIds.length > 0);

  // The status page is per project: the picker inside its tab, the first project in view until chosen.
  let statusPageProjectId = $state('');
  const statusPageId = $derived(scopeIds.includes(statusPageProjectId) ? statusPageProjectId : (scopeIds[0] ?? ''));
  const statusPageMonitors = $derived(
    scopeIds.length > 1 ? monitorList.filter((m) => m.projectId === statusPageId) : monitorList
  );

  const urlState = $derived(parseUptimeUrl(page.url));
  const activeTab = $derived(urlState.tab);

  function navigate(url: URL, replace: boolean) {
    goto(url, { replaceState: replace, keepFocus: true, noScroll: true });
  }

  function setTab(tab: UptimeTab) {
    navigate(writeUptimeUrl(page.url, { tab }), false);
  }


  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');
  $effect(() => {
    const a = layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v));
    const b = layoutStore.containerPadding.subscribe((v) => (containerPadding = v));
    return () => {
      a();
      b();
    };
  });

  let formOpen = $state(false);
  let formMode = $state<'create' | 'edit' | 'duplicate'>('create');
  let formMonitor = $state<Monitor | null>(null);

  let formHeartbeat = $state<{ service: string } | null>(null);

  function openCreate(heartbeat: { service: string } | null = null) {
    if (atMonitorLimit) return;
    formHeartbeat = heartbeat;
    formMode = 'create';
    formMonitor = null;
    formOpen = true;
  }

  function openEdit(monitor: Monitor) {
    formMode = 'edit';
    formMonitor = monitor;
    formOpen = true;
  }

  function openDuplicate(monitor: Monitor) {
    if (atMonitorLimit) return;
    formMode = 'duplicate';
    formMonitor = monitor;
    formOpen = true;
  }

  $effect(() => {
    const orgId = org?.id;
    if (!orgId) return;
    void projectsAttempt;
    let cancelled = false;
    projectsLoaded = false;
    projectsError = null;
    projectsAPI
      .getProjects(orgId)
      .then((res) => {
        if (cancelled) return;
        projects = res.projects;
        projectsLoaded = true;
      })
      .catch((err) => {
        if (cancelled) return;
        projects = [];
        projectsError = err instanceof Error ? err.message : 'Could not load projects';
        projectsLoaded = true;
      });
    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    const organization = org;
    const key = scopeKey;
    const list = listKey;
    if (!organization || !key) return;
    untrack(() => {
      monitoringStore.load(organization.id, list ? list.split(',') : undefined);
    });
  });

  // create=1 on the monitors tab opens the create dialog once, then leaves the URL clean.
  $effect(() => {
    if (urlState.create && urlState.tab === 'monitors' && hasScope) {
      untrack(() => openCreate(urlState.heartbeat));
      navigate(writeUptimeUrl(page.url, { create: false }), true);
    }
  });

  function reloadMonitors(quiet = false): Promise<unknown> {
    const jobs: Promise<unknown>[] = [];
    if (org && hasScope) jobs.push(monitoringStore.load(org.id, scopeAll ? undefined : listIds, quiet));
    if (org && usagePlan.loadUsage) jobs.push(loadMonitorUsage(org.id));
    return Promise.all(jobs);
  }

  // Off unless the user picks an interval: a tick refreshes quietly.
  const autoRefresh = createAutoRefresh({
    key: 'uptime',
    onRefresh: (reason) => reloadMonitors(reason === 'auto'),
    disabled: () => !org || !hasScope,
  });


  const selectedProject = $derived(projects.find((p) => p.id === statusPageId));
</script>


<svelte:head>
  <title>Uptime - LogTide</title>
</svelte:head>

{#snippet noProject()}
  {#if projectsError}
    <EmptyState variant="error" title="Could not load projects" description={projectsError}>
      {#snippet actions()}
        <Button variant="outline" size="sm" onclick={() => projectsAttempt++}>Retry</Button>
      {/snippet}
    </EmptyState>
  {:else}
    <!-- As tall as what it replaces, so the footer does not come up into view. -->
    <div class="min-h-[70vh]">
    <EmptyState
      variant="setup"
      title={projectsLoaded && projects.length === 0 ? 'Create a project first' : 'No projects in view'}
      description={projectsLoaded && projects.length === 0
        ? 'Monitors, status updates and the status page belong to a project.'
        : 'Choose projects in the scope bar to see their monitors and status page.'}
    >
      {#snippet actions()}
        {#if projectsLoaded && projects.length === 0}
          <Button size="sm" href="/dashboard/projects">Go to projects</Button>
        {/if}
      {/snippet}
    </EmptyState>
    </div>
  {/if}
{/snippet}

<div class="container mx-auto flex flex-col gap-2 {containerPadding} {maxWidthClass}">
  <PageHeader
    title="Uptime"
    description="Uptime and health checks for your services"
    appliesTo="project"
  >
    {#snippet actions()}
      <ScopeBar mode="multi" {projects} showTime={false} />
      <RefreshControl refresh={autoRefresh} busy={loading} disabled={!org || !hasScope} />
    {/snippet}
  </PageHeader>

  <Tabs.Root value={activeTab} onValueChange={(v) => { if (v) setTab(v as UptimeTab); }}>
    <div class="flex items-center justify-between gap-2 flex-wrap">
      <Tabs.List class="gap-1">
        <Tabs.Trigger value="monitors" class="gap-2">
          <Activity class="h-4 w-4" />
          <span>Monitors</span>
          {#if monitorList.length > 0}
            <Badge variant="secondary" class="ml-1 h-5 px-1.5 text-xs">{monitorList.length.toLocaleString('en-US')}</Badge>
          {/if}
        </Tabs.Trigger>
        <Tabs.Trigger value="status-updates" class="gap-2">
          <AlertTriangle class="h-4 w-4" />
          <span>Status updates</span>
        </Tabs.Trigger>
        <Tabs.Trigger value="maintenance" class="gap-2">
          <CalendarClock class="h-4 w-4" />
          <span>Maintenance</span>
        </Tabs.Trigger>
        <Tabs.Trigger value="status-page" class="gap-2">
          <Settings class="h-4 w-4" />
          <span>Status page</span>
        </Tabs.Trigger>
      </Tabs.List>

      <div class="flex items-center gap-2">
        {#if activeTab === 'monitors' && (hasScope || !projectsLoaded) && canManageOrg}
          <Button {@attach shortcutKey(PAGE_KEYS.create, 'New monitor')} size="sm" onclick={() => openCreate()} disabled={atMonitorLimit || !hasScope}>
            <Plus class="mr-2 h-4 w-4" />
            New monitor
          </Button>
        {/if}
      </div>
    </div>

    <Tabs.Content value="monitors" class="mt-4 space-y-4">
      {#if atMonitorLimit}
        <Alert data-testid="monitor-limit-reached" class="border-warning/40 bg-warning/10">
          <Gauge class="size-4 text-warning-text" />
          <AlertDescription>
            <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
              <span>{monitorLimitNotice}</span>
              {#if canManageOrg}
                <span class="flex items-center gap-3">
                  <UpgradeButton canManage={canManageOrg} />
                  <a
                    href="/dashboard/settings/usage"
                    class="text-sm font-medium underline underline-offset-4 hover:text-foreground"
                  >
                    View plan and usage
                  </a>
                </span>
              {/if}
            </div>
          </AlertDescription>
        </Alert>
      {/if}
      {#if !projectsLoaded}
        <PageSkeleton label="Loading monitors" rowClass="h-32" />
      {:else if !hasScope}
        {@render noProject()}
      {:else if error}
        <div class="min-h-[70vh]">
          <EmptyState variant="error" title="Could not load monitors" description={error}>
            {#snippet actions()}
              <Button variant="outline" size="sm" onclick={() => void reloadMonitors()}>Try again</Button>
            {/snippet}
          </EmptyState>
        </div>
      {:else}
        <MonitorList
          monitors={monitorList}
          projects={scopeProjects}
          {loading}
          orgId={org?.id ?? ''}
          bind:status={() => urlState.status, (v) => navigate(writeUptimeUrl(page.url, { status: v }), true)}
          bind:q={() => urlState.q, (v) => navigate(writeUptimeUrl(page.url, { q: v }), true)}
          onEdit={openEdit}
          onDuplicate={openDuplicate}
          onChanged={() => {
            if (usagePlan.reloadOnChanged) void reloadMonitors();
          }}
          onCreate={() => openCreate()}
          canManage={canManageOrg}
        />
      {/if}


      <MonitorForm
        bind:open={formOpen}
        mode={formMode}
        monitor={formMonitor}
        heartbeat={formHeartbeat}
        orgId={org?.id ?? ''}
        projectId={scopeIds[0] ?? ''}
        {projects}
        onSaved={() => void reloadMonitors()}
      />
    </Tabs.Content>

    <Tabs.Content value="status-updates" class="mt-4">
      {#if !hasScope || !org}
        {@render noProject()}
      {:else}
        <StatusUpdatesPanel
          orgId={org.id}
          projectIds={scopeIds}
          {scopeAll}
          projects={scopeProjects}
          monitors={monitorList}
          prefill={urlState.prefill}
        />
      {/if}
    </Tabs.Content>

    <Tabs.Content value="maintenance" class="mt-4">
      {#if !hasScope || !org}
        {@render noProject()}
      {:else}
        <MaintenancePanel orgId={org.id} projectIds={scopeIds} {scopeAll} projects={scopeProjects} monitors={monitorList} />
      {/if}
    </Tabs.Content>

    <Tabs.Content value="status-page" class="mt-4">
      {#if !selectedProject || !org}
        {@render noProject()}
      {:else}
        {#if scopeProjects.length > 1}
          <div class="mb-4 flex items-center gap-2" data-testid="status-page-project">
            <span class="text-sm text-muted-foreground">Project</span>
            <SelectField
              id="status-page-project"
              class="w-56"
              value={statusPageId}
              options={scopeProjects.map((p) => ({ value: p.id, label: p.name }))}
              onValueChange={(v) => (statusPageProjectId = v)}
            />
          </div>
        {/if}
        <StatusPageSettings
          orgId={org.id}
          orgSlug={org.slug}
          project={selectedProject}
          monitors={statusPageMonitors}
          onProjectChanged={(p) => (projects = projects.map((x) => (x.id === p.id ? p : x)))}
          onSaved={() => void reloadMonitors()}
        />
      {/if}
    </Tabs.Content>
  </Tabs.Root>
</div>
