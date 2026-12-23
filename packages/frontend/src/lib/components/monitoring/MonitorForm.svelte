<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { untrack } from 'svelte';
  import { monitoringStore } from '$lib/stores/monitoring';
  import { toastStore } from '$lib/stores/toast';
  import { currentOrganization } from '$lib/stores/organization';
  import {
    getMonitorChannels,
    previewDomain,
    type DomainPreview,
    setMonitorChannels,
    type Monitor,
    type MonitorType,
    type UpdateMonitorInput,
  } from '$lib/api/monitoring';
  import { logsAPI } from '$lib/api/logs';
  import { projectsAPI } from '$lib/api/projects';
  import { capabilitiesStore } from '$lib/stores/capabilities';
  import { instanceUpgradeEnabled } from '$lib/utils/upgrade-availability';
  import { describeApiError } from '$lib/utils/capability-error';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import { SelectField } from '$lib/components/ui/select';
  import * as Dialog from '$lib/components/ui/dialog';
  import ChannelSelector from '$lib/components/notification-channels/ChannelSelector.svelte';
  import WillNotify from '$lib/components/notification-channels/WillNotify.svelte';
  import MonitorTypeFields from './MonitorTypeFields.svelte';
  import { MONITOR_TYPE_OPTIONS } from './monitor-meta';
  import {
    SEVERITY_OPTIONS,
    buildPayload,
    defaultValues,
    hasProbeFields,
    intervalFloorMessage,
    intervalOptions,
    validateMonitorForm,
    valuesFromMonitor,
    type MonitorFormValues,
  } from './monitor-form-state';
  import Notice from '$lib/components/app/Notice.svelte';

  interface Props {
    open: boolean;
    mode: 'create' | 'edit' | 'duplicate';
    monitor?: Monitor | null;
    orgId: string;
    projectId: string;
    projects: { id: string; name: string; statusPageVisibility?: string }[];
    onSaved: (m: Monitor) => void;
    /** A new monitor starts as a log heartbeat of this service. */
    heartbeat?: { service: string } | null;
  }

  let {
    open = $bindable(false),
    mode,
    monitor = null,
    orgId,
    projectId,
    projects,
    onSaved,
    heartbeat = null,
  }: Props = $props();

  const uid = $props.id();
  const id = (name: string) => `${uid}-${name}`;

  const projectOptions = $derived(projects.map((p) => ({ value: p.id, label: p.name })));
  const severityOptions = SEVERITY_OPTIONS.map((sev) => ({
    value: sev,
    label: sev.charAt(0).toUpperCase() + sev.slice(1),
  }));

  const editing = $derived(mode === 'edit');
  const canManage = $derived(
    $currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin'
  );

  let values = $state<MonitorFormValues>(defaultValues('http'));
  let errors = $state<Record<string, string>>({});
  let channelIds = $state<string[]>([]);
  // Destinations are only written back after they loaded, so a failed or slow load cannot wipe them.
  let channelsState = $state<'idle' | 'loading' | 'loaded' | 'failed'>('idle');
  let selectedProjectId = $state('');
  let submitting = $state(false);
  let availableServices = $state<string[]>([]);
  let domainPreview = $state<DomainPreview | null>(null);
  let domainError = $state('');
  // Minimum check interval of the plan in seconds (null = none), read when the dialog opens.
  let intervalFloor = $state<number | null>(null);
  const presets = $derived(intervalOptions(intervalFloor));
  // Numeric fields the user has edited: a type change keeps those and swaps the rest.
  const touched = new Set<string>();

  // Initialise when the dialog opens or another monitor is edited. A reload that replaces the same
  // monitor object must not wipe what is being typed.
  const formKey = $derived(open ? `${mode}:${monitor?.id ?? ''}` : null);
  $effect(() => {
    if (formKey === null) return;
    untrack(() => {
      const currentMode = mode;
      const source = monitor;
      touched.clear();
      errors = {};
      intervalFloor = capabilitiesStore.limitOf('monitors.min_interval_seconds', orgId);
      selectedProjectId = source && currentMode !== 'create' ? source.projectId : projectId;
      values =
        source && currentMode !== 'create'
          ? valuesFromMonitor(source, currentMode === 'edit' ? 'edit' : 'duplicate')
          : heartbeat
            ? { ...defaultValues('log_heartbeat', intervalFloor), target: heartbeat.service, name: heartbeat.service }
            : defaultValues('http', intervalFloor);
      channelIds = [];
      channelsState = source && currentMode !== 'create' ? 'loading' : 'idle';
      if (source && currentMode !== 'create') {
        const wanted = source.id;
        getMonitorChannels(wanted, orgId)
          .then((res) => {
            if (!open || monitor?.id !== wanted) return;
            channelIds = res.channels.map((c) => c.id);
            channelsState = 'loaded';
          })
          .catch(() => {
            if (!open || monitor?.id !== wanted) return;
            channelsState = 'failed';
          });
      }
    });
  });

  // Service suggestions for log heartbeat monitors.
  $effect(() => {
    if (!open || values.type !== 'log_heartbeat' || !selectedProjectId) return;
    const pid = selectedProjectId;
    let cancelled = false;
    logsAPI
      .getServices({ projectId: pid })
      .then((services) => {
        if (!cancelled) availableServices = services;
      })
      .catch(() => {
        if (!cancelled) availableServices = [];
      });
    return () => {
      cancelled = true;
    };
  });

  // Whether the project has a status page at all. A caller that does not know has it read here.
  let readVisibility = $state.raw<Record<string, string | undefined>>({});
  const givenVisibility = $derived(projects.find((p) => p.id === selectedProjectId)?.statusPageVisibility);
  const noStatusPage = $derived((givenVisibility ?? readVisibility[selectedProjectId]) === 'disabled');
  $effect(() => {
    if (!open || !selectedProjectId || givenVisibility) return;
    const org = orgId;
    let cancelled = false;
    projectsAPI
      .getProjects(org)
      .then((res) => {
        if (!cancelled) readVisibility = Object.fromEntries(res.projects.map((p) => [p.id, p.statusPageVisibility]));
      })
      // Unknown says nothing: the fields work the same either way.
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  });

  // What the typed name will be monitored as, and whether it needs a date by hand.
  $effect(() => {
    const typed = open && values.type === 'domain' ? values.target.trim() : '';
    domainPreview = null;
    domainError = '';
    if (!typed) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      previewDomain(typed)
        .then((res) => {
          if (!cancelled) domainPreview = res;
        })
        .catch((err) => {
          if (!cancelled) domainError = err instanceof Error ? err.message : '';
        });
    }, 300);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  });

  function changeType(next: MonitorType) {
    const d = defaultValues(next, intervalFloor);
    const merged: MonitorFormValues = { ...values, type: next, target: '' };
    for (const key of ['intervalSeconds', 'timeoutSeconds', 'failureThreshold'] as const) {
      if (!touched.has(key)) merged[key] = d[key];
    }
    values = merged;
    errors = {};
  }

  function touch(key: string) {
    touched.add(key);
  }

  const title = $derived(
    mode === 'edit' ? 'Edit monitor' : mode === 'duplicate' ? 'Duplicate monitor' : 'New monitor'
  );

  async function handleSubmit(e: Event) {
    e.preventDefault();
    if (submitting) return;
    if (editing && channelsState === 'loading') return;
    const found = validateMonitorForm(
      values,
      editing,
      intervalFloor,
      monitor?.intervalSeconds,
      domainPreview?.manualDateRequired ?? false,
    );
    errors = found;
    if (Object.keys(found).length > 0) return;

    submitting = true;
    try {
      const payload = buildPayload(values, { organizationId: orgId, projectId: selectedProjectId });
      let saved: Monitor;
      if (editing && monitor) {
        const { organizationId: _o, projectId: _p, type: _t, ...patch } = payload;
        // An unchanged interval is left out, so a monitor stored under a later floor can still be edited.
        if (patch.intervalSeconds === monitor.intervalSeconds) delete patch.intervalSeconds;
        saved = await monitoringStore.update(monitor.id, orgId, patch as UpdateMonitorInput);
      } else {
        saved = await monitoringStore.create(payload);
      }

      if ((editing && channelsState === 'loaded') || (!editing && channelIds.length > 0)) {
        try {
          await setMonitorChannels(saved.id, orgId, channelIds);
        } catch (err) {
          toastStore.error(
            err instanceof Error
              ? `Monitor saved, but destinations were not updated: ${err.message}`
              : 'Monitor saved, but destinations were not updated'
          );
        }
      }

      toastStore.success(editing ? 'Monitor updated' : 'Monitor created');
      open = false;
      onSaved(saved);
    } catch (err) {
      toastStore.error(describeApiError(err, canManage, instanceUpgradeEnabled(), 'Could not save the monitor'));
    } finally {
      submitting = false;
    }
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
    <Dialog.Header>
      <Dialog.Title>{title}</Dialog.Title>
    </Dialog.Header>

    <form onsubmit={handleSubmit} class="grid grid-cols-1 gap-4 sm:grid-cols-2" novalidate>
      <div class="space-y-1.5 sm:col-span-2">
        <Label for={id('name')}>Name</Label>
        <Input
          id={id('name')}
          bind:value={values.name}
          maxlength={255}
          placeholder="Production API"
          aria-invalid={errors.name ? 'true' : undefined}
        />
        {#if errors.name}<p class="text-xs text-destructive-text">{errors.name}</p>{/if}
      </div>

      {#if !editing}
        <div class="space-y-1.5">
          <Label for={id('project')}>Project</Label>
          <SelectField
            id={id('project')}
            class="w-full"
            bind:value={selectedProjectId}
            options={projectOptions}
          />
        </div>
        <div class="space-y-1.5">
          <Label for={id('type')}>Type</Label>
          <SelectField
            id={id('type')}
            class="w-full"
            value={values.type}
            options={MONITOR_TYPE_OPTIONS}
            onValueChange={(v) => changeType(v as MonitorType)}
          />
        </div>
      {/if}

      <MonitorTypeFields
        bind:values
        {errors}
        {availableServices}
        {domainPreview}
        {domainError}
        idPrefix={uid}
      />

      <div class="space-y-1.5">
        <Label for={id('interval')}>Check interval (seconds)</Label>
        <Input
          id={id('interval')}
          inputmode="numeric"
          bind:value={values.intervalSeconds}
          oninput={() => touch('intervalSeconds')}
          aria-invalid={errors.intervalSeconds ? 'true' : undefined}
        />
        {#if intervalFloor !== null}
        <div class="flex flex-wrap gap-1">
          {#each presets as option (option.seconds)}
            <Button
              type="button"
              variant="outline"
              size="sm"
              class="h-6 px-2 text-xs"
              disabled={option.disabled}
              onclick={() => {
                touch('intervalSeconds');
                values.intervalSeconds = String(option.seconds);
              }}
            >
              {option.label}
            </Button>
          {/each}
        </div>
        {/if}
        {#if errors.intervalSeconds}
          <p class="text-xs text-destructive-text">{errors.intervalSeconds}</p>
        {:else if intervalFloor !== null}
          <p class="text-xs text-muted-foreground">{intervalFloorMessage(intervalFloor)}</p>
        {/if}
      </div>

      {#if hasProbeFields(values.type)}
        <div class="space-y-1.5">
          <Label for={id('timeout')}>Timeout (seconds)</Label>
          <Input
            id={id('timeout')}
            inputmode="numeric"
            bind:value={values.timeoutSeconds}
            oninput={() => touch('timeoutSeconds')}
            aria-invalid={errors.timeoutSeconds ? 'true' : undefined}
          />
          {#if errors.timeoutSeconds}
            <p class="text-xs text-destructive-text">{errors.timeoutSeconds}</p>
          {/if}
        </div>
      {/if}

      {#if values.type !== 'domain'}
      <div class="space-y-1.5">
        <Label for={id('threshold')}>Failure threshold</Label>
        <Input
          id={id('threshold')}
          inputmode="numeric"
          bind:value={values.failureThreshold}
          oninput={() => touch('failureThreshold')}
          aria-invalid={errors.failureThreshold ? 'true' : undefined}
        />
        {#if errors.failureThreshold}
          <p class="text-xs text-destructive-text">{errors.failureThreshold}</p>
        {:else}
          <p class="text-xs text-muted-foreground">Consecutive failures before the monitor goes down.</p>
        {/if}
      </div>
      {/if}

      <fieldset class="space-y-3 border-t pt-4 sm:col-span-2">
        <legend class="pr-2 text-sm font-medium">Alerting</legend>
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          {#if values.type !== 'domain'}
          <div class="space-y-1.5">
            <Label for={id('severity')}>Severity</Label>
            <SelectField
              id={id('severity')}
              class="w-full"
              bind:value={values.severity}
              options={severityOptions}
            />
          </div>
          {/if}
          <div class="flex flex-col justify-end gap-2">
            {#if values.type !== 'domain'}
              <label class="flex items-center gap-2 text-sm">
                <input type="checkbox" bind:checked={values.autoResolve} class="rounded" />
                Resolve the incident automatically on recovery
              </label>
            {:else}
              <p class="text-xs text-muted-foreground">
                An incident opens at the second notice and closes when the domain is renewed.
              </p>
            {/if}
            <label class="flex items-center gap-2 text-sm">
              <input type="checkbox" bind:checked={values.enabled} class="rounded" />
              Enabled
            </label>
          </div>
        </div>
        <div class="space-y-1.5">
          <Label>Notification destinations</Label>
          <ChannelSelector
            selectedIds={channelIds}
            onSelectionChange={(ids) => (channelIds = ids)}
            placeholder="Use the organization defaults"
          />
          {#if channelsState === 'failed'}
            <p class="text-xs text-destructive-text" role="alert">
              Could not load the current destinations. They will stay unchanged when you save.
            </p>
          {/if}
          <WillNotify eventType="monitoring" projectId={selectedProjectId} {channelIds} />
        </div>
      </fieldset>

      <fieldset class="space-y-3 border-t pt-4 sm:col-span-2">
        <legend class="pr-2 text-sm font-medium">Public status page</legend>
        {#if noStatusPage}
          <Notice compact text="This project has no public status page yet, so visitors see neither of these." data-testid="no-status-page">
            {#snippet actions()}
              <Button size="sm" variant="outline" class="h-8 max-md:h-11" href="/dashboard/uptime?tab=status-page&project={selectedProjectId}" target="_blank" rel="noopener">
                Set it up (opens in a new tab)
              </Button>
            {/snippet}
          </Notice>
        {/if}
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2">
          <div class="space-y-1.5">
            <Label for={id('display-name')}>Public display name</Label>
            <Input
              id={id('display-name')}
              bind:value={values.displayName}
              maxlength={255}
              placeholder={values.name.trim() || 'e.g. Checkout API'}
              aria-invalid={errors.displayName ? 'true' : undefined}
              aria-describedby={id('display-name-help')}
            />
            {#if errors.displayName}
              <p class="text-xs text-destructive-text">{errors.displayName}</p>
            {/if}
            <p id={id('display-name-help')} class="text-xs text-muted-foreground">
              Visitors see this instead of the internal name. Incidents opened by this monitor use it too. Empty keeps the name.
            </p>
          </div>
          <div class="space-y-1.5">
            <Label for={id('group')}>Group</Label>
            <Input
              id={id('group')}
              bind:value={values.groupName}
              maxlength={100}
              placeholder="e.g. Website, API"
              aria-invalid={errors.groupName ? 'true' : undefined}
              aria-describedby={id('group-help')}
            />
            {#if errors.groupName}
              <p class="text-xs text-destructive-text">{errors.groupName}</p>
            {/if}
            <p id={id('group-help')} class="text-xs text-muted-foreground">
              Monitors with the same group are listed together under this heading. Empty lists it with no heading.
            </p>
          </div>
        </div>
      </fieldset>

      <div class="flex justify-end gap-2 pt-2 sm:col-span-2">
        <Button type="button" variant="outline" onclick={() => (open = false)}>Cancel</Button>
        <Button {@attach shortcutKey(PAGE_KEYS.save, 'Save')} type="submit" disabled={submitting || (editing && channelsState === 'loading')}>
          {submitting ? 'Saving...' : editing ? 'Save changes' : 'Create monitor'}
        </Button>
      </div>
    </form>
  </Dialog.Content>
</Dialog.Root>
