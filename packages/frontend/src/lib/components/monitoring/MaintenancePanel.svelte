<script lang="ts">
  import ListKeys from '$lib/components/app/ListKeys.svelte';
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { toastStore } from '$lib/stores/toast';
  import type { Monitor } from '$lib/api/monitoring';
  import {
    createMaintenance,
    deleteMaintenance,
    listMaintenances,
    type MaintenanceItem,
  } from '$lib/api/status-page';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import * as Dialog from '$lib/components/ui/dialog';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { projectLabel } from '$lib/utils/scope-projects';
  import { SelectField } from '$lib/components/ui/select';
  import CalendarClock from '@lucide/svelte/icons/calendar-clock';
  import Plus from '@lucide/svelte/icons/plus';
  import MoreActions from '$lib/components/app/MoreActions.svelte';
  import StateBadge from '$lib/components/app/StateBadge.svelte';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import AffectedComponentsPicker from './AffectedComponentsPicker.svelte';
  import { monitorTitle } from './monitor-meta';
  import { parseUptimeUrl, writeUptimeUrl } from './uptime-url';

  interface Props {
    orgId: string;
    /** The projects in view; scheduling asks for one of them. */
    projectIds: string[];
    /** Nothing is selected in the scope bar: list every project of the organization (no projectId sent). */
    scopeAll?: boolean;
    projects?: { id: string; name: string }[];
    monitors: Monitor[];
  }

  let { orgId, projectIds, scopeAll = false, projects = [], monitors: allMonitors }: Props = $props();

  // A maintenance belongs to one project, the first in view unless the form says otherwise.
  let createProjectId = $state(untrack(() => projectIds[0] ?? ''));
  $effect(() => {
    const ids = projectIds;
    untrack(() => {
      if (!ids.includes(createProjectId)) createProjectId = ids[0] ?? '';
    });
  });
  const projectChoices = $derived(projects.filter((p) => projectIds.includes(p.id)));
  // Components of the project the window is created in; the rows name any monitor in view.
  const monitors = $derived(
    projectIds.length > 1 ? allMonitors.filter((m) => m.projectId === createProjectId) : allMonitors
  );

  const STATUS_LABELS: Record<string, string> = {
    scheduled: 'Scheduled',
    in_progress: 'In progress',
    completed: 'Completed',
  };
  // Maintenance states reuse the shared state tones.
  const STATUS_TONES: Record<string, string> = {
    scheduled: 'pending',
    in_progress: 'in_progress',
    completed: 'resolved',
  };

  let items = $state<MaintenanceItem[]>([]);
  let loading = $state(true);
  let loadError = $state<string | null>(null);

  let formOpen = $state(false);
  let title = $state('');
  let description = $state('');
  let start = $state('');
  let end = $state('');
  let suppress = $state(true);
  let monitorIds = $state<string[]>([]);
  let errors = $state<Record<string, string>>({});
  let submitting = $state(false);

  let deleteTarget = $state<MaintenanceItem | null>(null);
  let deleteOpen = $state(false);

  const monitorNames = $derived(new Map(allMonitors.map((m) => [m.id, monitorTitle(m)])));
  const urlState = $derived(parseUptimeUrl(page.url));

  async function load() {
    loading = true;
    loadError = null;
    try {
      const res = await listMaintenances(orgId, scopeAll ? undefined : projectIds.length === 1 ? projectIds[0] : projectIds);
      items = res.maintenances;
    } catch (err) {
      loadError = err instanceof Error ? err.message : 'Could not load maintenance windows';
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    orgId;
    scopeAll;
    projectIds.join(',');
    untrack(load);
  });

  function openForm() {
    createProjectId = projectIds.includes(createProjectId) ? createProjectId : (projectIds[0] ?? '');
    title = '';
    description = '';
    start = '';
    end = '';
    suppress = true;
    monitorIds = [];
    errors = {};
    formOpen = true;
  }

  // create=1 on this tab opens the dialog once per request.
  const wantOpen = $derived(urlState.create && urlState.tab === 'maintenance');
  let lastWant = false;
  $effect(() => {
    const want = wantOpen;
    untrack(() => {
      if (want && !lastWant) openForm();
      lastWant = want;
    });
  });
  $effect(() => {
    if (formOpen) return;
    untrack(() => {
      if (page.url.searchParams.get('create') === '1') {
        goto(writeUptimeUrl(page.url, { create: false }), {
          replaceState: true,
          keepFocus: true,
          noScroll: true,
        });
      }
    });
  });

  function validate(): Record<string, string> {
    const found: Record<string, string> = {};
    if (!title.trim()) found.title = 'Enter a title';
    if (!start) found.start = 'Choose a start time';
    if (!end) found.end = 'Choose an end time';
    if (start && end && new Date(end).getTime() <= new Date(start).getTime()) {
      found.end = 'The end must be after the start';
    }
    return found;
  }

  async function submit(e: Event) {
    e.preventDefault();
    if (submitting) return;
    errors = validate();
    if (Object.keys(errors).length > 0) return;
    submitting = true;
    try {
      await createMaintenance({
        organizationId: orgId,
        projectId: createProjectId,
        title: title.trim(),
        description: description.trim() || undefined,
        scheduledStart: new Date(start).toISOString(),
        scheduledEnd: new Date(end).toISOString(),
        autoUpdateStatus: suppress,
        monitorIds,
      });
      toastStore.success('Maintenance scheduled');
      formOpen = false;
      await load();
    } catch (err) {
      toastStore.error(err instanceof Error ? err.message : 'Could not schedule the maintenance');
    } finally {
      submitting = false;
    }
  }

  function askDelete(item: MaintenanceItem) {
    deleteTarget = item;
    deleteOpen = true;
  }

  async function confirmDelete() {
    const item = deleteTarget;
    if (!item) return;
    try {
      await deleteMaintenance(item.id, orgId);
    } catch (err) {
      toastStore.error(err instanceof Error ? err.message : 'Could not delete the maintenance');
      throw err;
    }
    toastStore.success('Maintenance deleted');
    await load();
  }

  let list = $state<HTMLElement | null>(null);
</script>

<div class="space-y-4">
  <div class="flex flex-wrap items-center justify-between gap-2">
    <div>
      <h2 class="text-base font-semibold">Maintenance</h2>
      <p class="text-sm text-muted-foreground">
        Planned windows shown on the status page. Monitor alerts can be paused during a window.
      </p>
    </div>
    <Button {@attach shortcutKey(PAGE_KEYS.create, 'New maintenance window')} size="sm" onclick={openForm}>
      <Plus class="mr-2 h-4 w-4" />
      Schedule maintenance
    </Button>
  </div>

  {#if loadError}
    <EmptyState variant="error" title="Could not load maintenance" description={loadError}>
      {#snippet actions()}
        <Button variant="outline" size="sm" onclick={load}>Try again</Button>
      {/snippet}
    </EmptyState>
  {:else if !loading && items.length === 0}
    <EmptyState
      variant="no-data"
      icon={CalendarClock as never}
      title="No maintenance scheduled"
      description="Schedule a window to tell visitors about planned work."
    />
  {:else}
    <ListKeys {list} />
    <ul bind:this={list} class="space-y-2">
      {#each items as m (m.id)}
        <li data-list-row class="rounded-lg border bg-card px-4 py-3" data-testid="maintenance-row">
          <div class="flex items-center justify-between gap-2">
            <div class="flex min-w-0 flex-wrap items-center gap-2">
              <StateBadge state={STATUS_TONES[m.status] ?? 'pending'} label={STATUS_LABELS[m.status] ?? m.status} />
              <span class="text-sm font-medium">{m.title}</span>
            </div>
            <MoreActions
              row
              label="Actions for {m.title}"
              actions={[{ label: 'Delete', icon: Trash2, destructive: true, onSelect: () => askDelete(m) }]}
            />
          </div>
          {#if projectIds.length > 1}
            <p class="mt-1 text-xs text-muted-foreground" data-testid="row-project">{projectLabel(projects, m.projectId)}</p>
          {/if}
          {#if m.description}
            <p class="mt-1 text-xs text-muted-foreground">{m.description}</p>
          {/if}
          <p class="mt-1 text-xs text-muted-foreground">
            <Timestamp value={m.scheduledStart} precision="minute" />
            <span> to </span>
            <Timestamp value={m.scheduledEnd} precision="minute" />
          </p>
          {#if m.monitorIds.length > 0}
            <div class="mt-2 flex flex-wrap gap-1.5">
              {#each m.monitorIds as mid (mid)}
                <span
                  class="inline-flex items-center rounded-md border bg-muted px-2 py-0.5 text-xs text-muted-foreground"
                  data-testid="affected-chip"
                >
                  {monitorNames.get(mid) ?? 'Deleted monitor'}
                </span>
              {/each}
            </div>
          {/if}
          {#if m.autoUpdateStatus}
            <p class="mt-1 text-xs text-muted-foreground">
              Checks are paused during the window{m.monitorIds.length > 0 ? ' for the affected components' : ' for every monitor'}.
            </p>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}
</div>

<Dialog.Root bind:open={formOpen}>
  <Dialog.Content class="max-h-[90vh] overflow-y-auto sm:max-w-xl">
    <Dialog.Header>
      <Dialog.Title>Schedule maintenance</Dialog.Title>
      <Dialog.Description>Times use your browser's time zone.</Dialog.Description>
    </Dialog.Header>
    <form onsubmit={submit} class="grid grid-cols-1 gap-3 sm:grid-cols-2" novalidate>
      {#if projectChoices.length > 1}
        <div class="space-y-1.5 sm:col-span-2">
          <Label for="maint-project">Project</Label>
          <SelectField
            id="maint-project"
            class="w-full"
            value={createProjectId}
            options={projectChoices.map((p) => ({ value: p.id, label: p.name }))}
            onValueChange={(v) => {
              createProjectId = v;
              monitorIds = [];
            }}
          />
        </div>
      {/if}
      <div class="space-y-1.5 sm:col-span-2">
        <Label for="maint-title">Title</Label>
        <Input
          id="maint-title"
          bind:value={title}
          maxlength={255}
          placeholder="Database upgrade"
          aria-invalid={errors.title ? 'true' : undefined}
        />
        {#if errors.title}<p class="text-xs text-destructive-text">{errors.title}</p>{/if}
      </div>
      <div class="space-y-1.5 sm:col-span-2">
        <Label for="maint-description">Description (optional)</Label>
        <textarea
          id="maint-description"
          bind:value={description}
          rows="2"
          maxlength="5000"
          class="w-full rounded-md border border-input bg-background px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-ring"
        ></textarea>
      </div>
      <div class="space-y-1.5">
        <Label for="maint-start">Start</Label>
        <Input
          id="maint-start"
          type="datetime-local"
          bind:value={start}
          aria-invalid={errors.start ? 'true' : undefined}
        />
        {#if errors.start}<p class="text-xs text-destructive-text">{errors.start}</p>{/if}
      </div>
      <div class="space-y-1.5">
        <Label for="maint-end">End</Label>
        <Input
          id="maint-end"
          type="datetime-local"
          bind:value={end}
          aria-invalid={errors.end ? 'true' : undefined}
        />
        {#if errors.end}<p class="text-xs text-destructive-text">{errors.end}</p>{/if}
      </div>
      <div class="sm:col-span-2">
        <AffectedComponentsPicker {monitors} bind:selected={monitorIds} />
      </div>
      <div class="sm:col-span-2">
        <label class="flex items-center gap-2 text-sm">
          <input type="checkbox" bind:checked={suppress} class="rounded" />
          Pause monitor checks during maintenance
        </label>
        <p class="mt-1 text-xs text-muted-foreground">
          Pauses the checks (and so the alerts) of the affected components, or of every monitor in the project when
          none is selected. The maintenance starts and ends at its times either way.
        </p>
      </div>
      <div class="flex justify-end gap-2 sm:col-span-2">
        <Button type="button" variant="outline" onclick={() => (formOpen = false)}>Cancel</Button>
        <Button type="submit" disabled={submitting}>
          {submitting ? 'Scheduling...' : 'Schedule maintenance'}
        </Button>
      </div>
    </form>
  </Dialog.Content>
</Dialog.Root>

<ConfirmDialog
  bind:open={deleteOpen}
  title="Delete maintenance"
  description={deleteTarget ? `"${deleteTarget.title}" is removed from the status page.` : undefined}
  confirmLabel="Delete maintenance"
  onConfirm={confirmDelete}
/>
