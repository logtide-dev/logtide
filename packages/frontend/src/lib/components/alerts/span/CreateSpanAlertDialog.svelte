<!--
  Create or edit a span alert rule (alertType 'span').

  Props:
    open            bindable
    organizationId
    projectId       project of a new rule (a rule always watches exactly one); ignored when `rule` is set
    seed            fields a "Create alert" entry point fills in (filters, group-by, measure)
    current         the current value of the seed measure, to suggest a threshold
    notes           what the seed cannot say or says differently, shown under the form title
    rule            span rule to edit, or to copy when `mode` is 'create'
    mode            'create' (default) or 'edit'
    toastOnSave     show the success toast (default); a host that shows its own passes false
    onSaved         called with the saved rule

  Fields the form does not show (anything the stored config carries beyond what is edited here) are
  kept on edit. The rule type and the project cannot change.
-->
<script lang="ts">
  import { untrack } from 'svelte';
  import X from '@lucide/svelte/icons/x';
  import {
    METRIC_ALERT_MAX_EVALUATIONS,
    METRIC_ALERT_MIN_EVALUATIONS,
    METRIC_ALERT_WINDOW_LABELS,
    METRIC_ALERT_WINDOW_MINUTES,
    METRIC_ALERT_WINDOWS,
    SEVERITIES,
    SPAN_ALERT_DEFAULT_MIN_SPANS,
    SPAN_ALERT_MAX_MIN_SPANS,
    SPAN_ALERT_MEASURES,
    SPAN_ALERT_MEASURE_LABELS,
    SPAN_KINDS,
    spanAlertUnit,
    type MetricAlertCondition,
    type MetricAlertWindow,
    type Severity,
    type SpanAlertConfig,
    type SpanAlertMeasure,
  } from '@logtide/shared';
  import { alertsAPI, type AlertRule, type SpanAlertPreview as PreviewResult } from '$lib/api/alerts';
  import { tracesAPI } from '$lib/api/traces';
  import { toastStore } from '$lib/stores/toast';
  import { describeApiError } from '$lib/utils/capability-error';
  import { viewerCanManageOrg } from '$lib/utils/viewer-role';
  import { instanceUpgradeEnabled } from '$lib/utils/upgrade-availability';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { SelectField } from '$lib/components/ui/select';
  import Button from '$lib/components/ui/button/button.svelte';
  import { ChannelSelector } from '$lib/components/notification-channels';
  import WillNotify from '$lib/components/notification-channels/WillNotify.svelte';
  import GroupByPicker from '$lib/components/traces/GroupByPicker.svelte';
  import { validateAttr } from '$lib/components/traces/attr';
  import SpanAlertPreview from './SpanAlertPreview.svelte';
  import {
    defaultSpanAlertName,
    suggestSpanThreshold,
    usesMinSpans,
    validateSpanAlert,
    type SpanAlertDraft,
  } from './span-alert-model';

  interface Props {
    open: boolean;
    organizationId: string;
    projectId?: string | null;
    /** Offered when no project is fixed: a span alert belongs to exactly one. */
    projects?: { id: string; name: string }[];
    seed?: Partial<SpanAlertConfig>;
    current?: number | null;
    notes?: string[];
    rule?: AlertRule | null;
    mode?: 'create' | 'edit';
    toastOnSave?: boolean;
    onSaved?: (rule: AlertRule) => void;
  }

  let {
    open = $bindable(false),
    organizationId,
    projectId = null,
    projects = [],
    seed = undefined,
    current = null,
    notes = [],
    rule = null,
    mode = 'create',
    toastOnSave = true,
    onSaved,
  }: Props = $props();

  const PREVIEW_DEBOUNCE_MS = 500;
  const PREVIEW_TIMEOUT_MS = 30_000;
  const KEY_RANGE_MS = 7 * 24 * 3600_000;
  const DEFAULT_WINDOW: MetricAlertWindow = '5m';

  const MEASURE_OPTIONS = SPAN_ALERT_MEASURES.map((m) => ({ value: m, label: SPAN_ALERT_MEASURE_LABELS[m] }));
  const CONDITION_OPTIONS = [
    { value: 'above', label: 'Above' },
    { value: 'below', label: 'Below' },
  ];
  const WINDOW_OPTIONS = METRIC_ALERT_WINDOWS.map((w) => ({ value: w, label: METRIC_ALERT_WINDOW_LABELS[w] }));
  const SEVERITY_OPTIONS = SEVERITIES.map((s) => ({ value: s, label: s.charAt(0).toUpperCase() + s.slice(1) }));
  const RENOTIFY_OPTIONS = [
    { value: '', label: 'Never' },
    { value: '15', label: 'Every 15 minutes' },
    { value: '30', label: 'Every 30 minutes' },
    { value: '60', label: 'Every hour' },
    { value: '240', label: 'Every 4 hours' },
    { value: '1440', label: 'Every day' },
  ];
  const STATUS_OPTIONS = ['OK', 'ERROR', 'UNSET'] as const;

  // The config the form started from. Whatever it carries beyond the fields edited here is kept on save.
  let base = $state<Partial<SpanAlertConfig>>({});
  let name = $state('');
  let measure = $state<string>('p95Ms');
  let condition = $state<string>('above');
  // bind:value on a number input yields a number (or null when empty).
  let thresholdText = $state<string | number | null>('');
  let thresholdTouched = false;
  let windowValue = $state<string>(DEFAULT_WINDOW);
  let forText = $state<string | number | null>('2');
  let minSpansText = $state<string | number | null>(String(SPAN_ALERT_DEFAULT_MIN_SPANS));
  let severity = $state<string>('high');
  let renotify = $state('');
  let channelIds = $state<string[]>([]);
  let services = $state<string[]>([]);
  let serviceDraft = $state('');
  let operation = $state('');
  let kinds = $state<string[]>([]);
  let statuses = $state<string[]>([]);
  let attr = $state('');
  let minDurationText = $state<string | number | null>('');
  let maxDurationText = $state<string | number | null>('');
  let groupBy = $state<string[]>([]);
  let saving = $state(false);
  let submitted = $state(false);
  let seedMeasure = $state<string | null>(null);

  let preview = $state<PreviewResult | null>(null);
  let previewLoading = $state(false);
  let previewError = $state<string | null>(null);

  const editing = $derived(mode === 'edit' && !!rule);
  let projectChoice = $state('');
  const choosesProject = $derived(!rule && !projectId && projects.length > 0);
  const effectiveProjectId = $derived(
    rule ? rule.projectId : projectId || (projects.length === 1 ? projects[0].id : projectChoice) || null,
  );
  const measureId = $derived(measure as SpanAlertMeasure);
  const unit = $derived(spanAlertUnit(measureId));
  const showMinSpans = $derived(usesMinSpans(measureId));

  function numberOf(v: string | number | null): number | null {
    if (v === null || String(v).trim() === '') return null;
    const n = Number(v);
    return Number.isFinite(n) ? n : Number.NaN;
  }

  const thresholdValue = $derived(numberOf(thresholdText));

  // A span is read in the window of its start time, so one longer than the window plus a minute is never seen.
  const windowMs = $derived(METRIC_ALERT_WINDOW_MINUTES[windowValue as MetricAlertWindow] * 60_000);
  const minDurationMs = $derived(numberOf(minDurationText));
  const longMinDuration = $derived(minDurationMs !== null && Number.isFinite(minDurationMs) && minDurationMs > windowMs);

  const thresholdMs = $derived(unit === 'ms' && condition === 'above' ? numberOf(thresholdText) : null);
  const longThreshold = $derived(thresholdMs !== null && Number.isFinite(thresholdMs) && thresholdMs >= windowMs);

  /** The config the form describes; the threshold is null while empty. */
  const draftConfig = $derived.by(() => {
    const min = numberOf(minDurationText);
    const max = numberOf(maxDurationText);
    const filters: SpanAlertConfig['filters'] = { ...(base.filters ?? {}) };
    // A cleared field removes its key; keys this form does not know stay as they were.
    if (services.length > 0) filters.service = [...services];
    else delete filters.service;
    if (operation.trim() !== '') filters.operation = operation.trim();
    else delete filters.operation;
    if (kinds.length > 0) filters.kind = [...kinds] as typeof filters.kind;
    else delete filters.kind;
    if (statuses.length > 0) filters.status = [...statuses] as typeof filters.status;
    else delete filters.status;
    if (attr.trim() !== '') filters.attr = attr.trim();
    else delete filters.attr;
    if (min !== null) filters.minDurationMs = min;
    else delete filters.minDurationMs;
    if (max !== null) filters.maxDurationMs = max;
    else delete filters.maxDurationMs;
    return {
      ...base,
      measure: measureId,
      filters,
      groupBy: [...groupBy],
      condition: condition as MetricAlertCondition,
      threshold: thresholdValue,
      window: windowValue as MetricAlertWindow,
      forEvaluations: Number(forText),
      severity: severity as Severity,
      // Count and throughput do not use it: the stored value (or the default) stays.
      minSpans: showMinSpans ? (numberOf(minSpansText) ?? Number.NaN) : (base.minSpans ?? SPAN_ALERT_DEFAULT_MIN_SPANS),
    };
  });

  const draft = $derived<SpanAlertDraft>({
    name,
    projectId: effectiveProjectId ?? null,
    config: draftConfig as SpanAlertDraft['config'],
  });
  const validation = $derived(validateSpanAlert(draft));
  // The preview does not need a name.
  const previewValidation = $derived(
    validateSpanAlert({ ...draft, name: draft.name.trim() === '' ? 'preview' : draft.name })
  );
  const previewBody = $derived(
    previewValidation.ok && effectiveProjectId
      ? JSON.stringify({ projectId: effectiveProjectId, spanConfig: draftConfig })
      : null
  );
  const previewMessage = $derived(
    !previewValidation.ok ? `The preview needs a complete rule: ${previewValidation.message}` : previewError
  );

  /** The reason of the first failing field, when it is this one (the name only once a save was tried). */
  function reason(field: string): string | null {
    if (validation.ok || validation.field !== field) return null;
    if (field === 'name' && !submitted) return null;
    return validation.message;
  }
  const attrState = $derived(validateAttr(attr, 'span'));

  // Reset the form every time the dialog opens.
  $effect(() => {
    if (!open) return;
    untrack(() => {
      const config = rule?.spanConfig ?? null;
      const start: Partial<SpanAlertConfig> = config ?? seed ?? {};
      base = JSON.parse(JSON.stringify(config ?? {})) as Partial<SpanAlertConfig>;
      submitted = false;
      projectChoice = '';
      saving = false;
      preview = null;
      previewError = null;
      previewLoading = false;
      thresholdTouched = false;
      seedMeasure = config ? null : (seed?.measure ?? null);
      const f = start.filters ?? {};
      measure = start.measure ?? 'p95Ms';
      condition = start.condition ?? 'above';
      windowValue = start.window ?? DEFAULT_WINDOW;
      forText = String(start.forEvaluations ?? 2);
      severity = start.severity ?? 'high';
      minSpansText = String(start.minSpans ?? SPAN_ALERT_DEFAULT_MIN_SPANS);
      services = [...(f.service ?? [])];
      serviceDraft = '';
      operation = f.operation ?? '';
      kinds = [...(f.kind ?? [])];
      statuses = [...(f.status ?? [])];
      attr = f.attr ?? '';
      minDurationText = f.minDurationMs === undefined ? '' : String(f.minDurationMs);
      maxDurationText = f.maxDurationMs === undefined ? '' : String(f.maxDurationMs);
      groupBy = [...(start.groupBy ?? [])];
      if (config && rule) {
        name = mode === 'edit' ? rule.name : `${rule.name} (copy)`;
        renotify = rule.renotifyMinutes ? String(rule.renotifyMinutes) : '';
        channelIds = [...(rule.channelIds ?? [])];
        thresholdText = String(config.threshold);
      } else {
        name = defaultSpanAlertName(start);
        renotify = '';
        channelIds = [];
        thresholdText = String(
          suggestSpanThreshold(
            (start.measure ?? 'p95Ms') as SpanAlertMeasure,
            (start.condition ?? 'above') as MetricAlertCondition,
            seed?.measure === (start.measure ?? 'p95Ms') ? current : null
          )
        );
      }
    });
  });

  // A new measure or condition on an untouched threshold gets a fresh suggestion.
  function resuggest() {
    if (editing || thresholdTouched) return;
    const same = seedMeasure !== null && seedMeasure === measure;
    thresholdText = String(suggestSpanThreshold(measureId, condition as MetricAlertCondition, same ? current : null));
  }

  // Preview: debounced, one request in flight, a stale answer never replaces a newer one, and never a
  // request for a rule the server would refuse.
  $effect(() => {
    const body = open ? previewBody : null;
    if (body === null) {
      untrack(() => {
        preview = null;
        previewError = null;
        previewLoading = false;
      });
      return;
    }
    const input = JSON.parse(body) as { projectId: string; spanConfig: SpanAlertConfig };
    const controller = new AbortController();
    let cancelled = false;
    let timedOut = false;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    untrack(() => {
      previewLoading = true;
      previewError = null;
    });
    const timer = setTimeout(async () => {
      timeout = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, PREVIEW_TIMEOUT_MS);
      try {
        const res = await alertsAPI.previewSpan(input, { signal: controller.signal });
        if (!cancelled) preview = res;
      } catch (e) {
        if (cancelled) return;
        previewError = timedOut
          ? 'The preview took too long. You can still save the rule.'
          : e instanceof Error
            ? e.message
            : 'Could not load the preview';
      } finally {
        clearTimeout(timeout);
        if (!cancelled) previewLoading = false;
      }
    }, PREVIEW_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      clearTimeout(timeout);
      controller.abort();
    };
  });

  function loadKeys() {
    const id = effectiveProjectId;
    if (!id) return Promise.resolve([]);
    const to = new Date();
    return tracesAPI.getSpanAttributeKeys({
      projectId: id,
      from: new Date(to.getTime() - KEY_RANGE_MS).toISOString(),
      to: to.toISOString(),
    });
  }

  function addService() {
    const value = serviceDraft.trim();
    if (value === '') return;
    if (!services.includes(value)) services = [...services, value];
    serviceDraft = '';
  }

  function toggle(list: string[], value: string): string[] {
    return list.includes(value) ? list.filter((v) => v !== value) : [...list, value];
  }

  async function save() {
    submitted = true;
    if (!validation.ok || thresholdValue === null) return;
    const spanConfig = { ...draftConfig, threshold: thresholdValue } as SpanAlertConfig;
    saving = true;
    try {
      const renotifyMinutes = renotify === '' ? null : Number(renotify);
      const res =
        editing && rule
          ? await alertsAPI.updateAlertRule(organizationId, rule.id, {
              name: name.trim(),
              spanConfig,
              channelIds,
              renotifyMinutes,
            })
          : await alertsAPI.createAlertRule({
              organizationId,
              name: name.trim(),
              alertType: 'span',
              projectId: effectiveProjectId as string,
              spanConfig,
              channelIds,
              renotifyMinutes,
            });
      if (toastOnSave) toastStore.success(editing ? 'Span alert updated' : 'Span alert created');
      open = false;
      onSaved?.(res.alertRule);
    } catch (e) {
      toastStore.error(describeApiError(e, viewerCanManageOrg(), instanceUpgradeEnabled(), 'Could not save the alert'));
    } finally {
      saving = false;
    }
  }

  const toggleClass =
    'inline-flex h-8 items-center rounded-md border px-2.5 text-xs font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:h-11';
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="flex flex-col gap-0 overflow-hidden p-0 sm:max-w-3xl" data-testid="span-alert-dialog">
    <Dialog.Header class="shrink-0 px-6 pb-3 pt-6 pr-12">
      <Dialog.Title>{editing ? 'Edit span alert' : 'Create span alert'}</Dialog.Title>
      <Dialog.Description>
        Get notified when a measure of the spans of one project crosses a threshold. A group-by alerts per group.
      </Dialog.Description>
    </Dialog.Header>

    <form
      class="min-h-0 flex-1 space-y-4 overflow-y-auto overflow-x-hidden px-6 py-3"
      data-dialog-scroll-body
      onsubmit={(e) => {
        e.preventDefault();
        void save();
      }}
    >
      {#if notes.length > 0 && !editing}
        <ul class="space-y-0.5 rounded-md border bg-muted/40 px-3 py-2 text-xs text-muted-foreground" data-testid="span-seed-notes">
          {#each notes as note (note)}
            <li>{note}</li>
          {/each}
        </ul>
      {/if}

      {#if choosesProject}
        <div class="min-w-0 space-y-1">
          <Label for="span-alert-project">Project</Label>
          <SelectField
            id="span-alert-project"
            class="w-full max-md:h-11"
            placeholder="Select a project"
            bind:value={() => effectiveProjectId ?? '', (v) => (projectChoice = v)}
            options={projects.map((p) => ({ value: p.id, label: p.name }))}
          />
        </div>
      {/if}

      {#if !effectiveProjectId}
        <p class="text-sm text-destructive-text" role="alert" data-testid="span-no-project">
          A span alert belongs to one project. Select a project first.
        </p>
      {/if}

      <div class="min-w-0 space-y-1">
        <Label for="span-alert-name">Name</Label>
        <Input id="span-alert-name" class="max-md:h-11" bind:value={name} />
        {#if reason('name')}<p class="text-xs text-destructive-text" role="alert">{reason('name')}</p>{/if}
      </div>

      <div class="grid gap-3 sm:grid-cols-3">
        <div class="min-w-0 space-y-1">
          <Label for="span-alert-measure">Measure</Label>
          <SelectField
            id="span-alert-measure"
            class="w-full max-md:h-11"
            bind:value={measure}
            options={MEASURE_OPTIONS}
            onValueChange={resuggest}
          />
        </div>
        <div class="min-w-0 space-y-1">
          <Label for="span-alert-condition">Condition</Label>
          <SelectField
            id="span-alert-condition"
            class="w-full max-md:h-11"
            bind:value={condition}
            options={CONDITION_OPTIONS}
            onValueChange={resuggest}
          />
        </div>
        <div class="min-w-0 space-y-1">
          <Label for="span-alert-threshold">Threshold</Label>
          <div class="flex items-center gap-2">
            <Input
              id="span-alert-threshold"
              class="min-w-0 max-md:h-11"
              type="number"
              step="any"
              min="0"
              max={measure === 'errorRate' ? 100 : undefined}
              bind:value={thresholdText}
              oninput={() => (thresholdTouched = true)}
            />
            <span class="shrink-0 text-sm text-muted-foreground" data-testid="threshold-unit">{unit}</span>
          </div>
          {#if reason('threshold')}<p class="text-xs text-destructive-text" role="alert">{reason('threshold')}</p>{/if}
        </div>
      </div>

      <div class="grid gap-3 sm:grid-cols-4">
        <div class="min-w-0 space-y-1">
          <Label for="span-alert-window">Window</Label>
          <SelectField id="span-alert-window" class="w-full max-md:h-11" bind:value={windowValue} options={WINDOW_OPTIONS} />
        </div>
        <div class="min-w-0 space-y-1">
          <Label for="span-alert-for">For (checks in a row)</Label>
          <Input
            id="span-alert-for"
            class="max-md:h-11"
            type="number"
            min={METRIC_ALERT_MIN_EVALUATIONS}
            max={METRIC_ALERT_MAX_EVALUATIONS}
            bind:value={forText}
          />
          {#if reason('forEvaluations')}<p class="text-xs text-destructive-text" role="alert">{reason('forEvaluations')}</p>{/if}
        </div>
        <div class="min-w-0 space-y-1">
          <Label for="span-alert-severity">Severity</Label>
          <SelectField id="span-alert-severity" class="w-full max-md:h-11" bind:value={severity} options={SEVERITY_OPTIONS} />
        </div>
        {#if showMinSpans}
          <div class="min-w-0 space-y-1" data-testid="span-min-spans">
            <Label for="span-alert-min-spans">Minimum spans</Label>
            <Input
              id="span-alert-min-spans"
              class="max-md:h-11"
              type="number"
              min="1"
              max={SPAN_ALERT_MAX_MIN_SPANS}
              bind:value={minSpansText}
            />
            {#if reason('minSpans')}<p class="text-xs text-destructive-text" role="alert">{reason('minSpans')}</p>{/if}
          </div>
        {/if}
      </div>

      {#if longThreshold}
        <p class="text-xs text-warning-text" role="status" data-testid="long-threshold-warning">
          The threshold is as long as the window. Spans longer than the window plus a minute are never seen, so this
          rule may not fire. Choose a longer window.
        </p>
      {/if}

      <div class="min-w-0 space-y-1 sm:w-1/2 sm:pr-1.5">
        <Label for="span-alert-renotify">Re-notify while firing</Label>
        <SelectField id="span-alert-renotify" class="w-full max-md:h-11" bind:value={renotify} options={RENOTIFY_OPTIONS} />
      </div>

      <p class="text-xs text-muted-foreground">
        Checked every minute over the {(WINDOW_OPTIONS.find((w) => w.value === windowValue)?.label ?? 'window').toLowerCase()}, ending one minute ago
        because spans arrive when they end. A span is counted in the window it started in, so one longer than the window plus
        a minute is never seen: use a longer window for long operations. The alert
        fires after the condition holds for the given number of checks in a row and resolves on the first check where it
        does not.
        {#if showMinSpans}
          A group with fewer stored spans than the minimum has no value and keeps its current state, so one slow request at
          night does not page anyone.
        {:else}
          A window without spans counts as 0, so a below rule fires when traffic stops.
        {/if}
      </p>

      <SpanAlertPreview
        {preview}
        loading={previewLoading}
        error={previewMessage}
        {unit}
        condition={condition as MetricAlertCondition}
      />

      <fieldset class="min-w-0 space-y-3 rounded-md border p-3" data-testid="span-filters">
        <legend class="px-1 text-sm font-medium">Filters</legend>

        <div class="min-w-0 space-y-1">
          <Label for="span-alert-service">Services</Label>
          <div class="flex gap-2">
            <Input
              id="span-alert-service"
              class="min-w-0 max-md:h-11"
              placeholder="Add a service name and press Enter"
              bind:value={serviceDraft}
              onkeydown={(e) => {
                if (e.key !== 'Enter') return;
                e.preventDefault();
                addService();
              }}
            />
            <Button type="button" variant="outline" class="shrink-0 max-md:h-11" onclick={addService}>Add</Button>
          </div>
          {#if services.length > 0}
            <ul class="flex flex-wrap gap-1.5" aria-label="Selected services">
              {#each services as s (s)}
                <li class="inline-flex max-w-full items-center gap-1 rounded-md border bg-muted/40 pl-2 pr-0.5 text-xs" data-testid="span-service-chip">
                  <span class="min-w-0 truncate" title={s}>{s}</span>
                  <button
                    type="button"
                    class="inline-flex size-6 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-md:size-11"
                    aria-label="Remove service {s}"
                    onclick={() => (services = services.filter((v) => v !== s))}
                  >
                    <X class="size-3.5" aria-hidden="true" />
                  </button>
                </li>
              {/each}
            </ul>
          {/if}
          {#if reason('service')}<p class="text-xs text-destructive-text" role="alert">{reason('service')}</p>{/if}
        </div>

        <div class="grid gap-3 sm:grid-cols-2">
          <div class="min-w-0 space-y-1">
            <Label for="span-alert-operation">Operation</Label>
            <Input id="span-alert-operation" class="max-md:h-11" placeholder="Exact operation name" bind:value={operation} />
          </div>
          <div class="min-w-0 space-y-1">
            <Label for="span-alert-attr">Attributes</Label>
            <Input id="span-alert-attr" class="max-md:h-11" placeholder="http.route:/checkout -tenant:test" bind:value={attr} />
            {#if !attrState.ok}
              <p class="text-xs text-destructive-text" role="alert" data-testid="span-attr-error">{attrState.error}</p>
            {/if}
          </div>
        </div>

        <div class="grid gap-3 sm:grid-cols-2">
          <div class="min-w-0 space-y-1">
            <span class="text-sm font-medium leading-none" id="span-alert-kind-label">Kind</span>
            <div class="flex flex-wrap gap-1.5" role="group" aria-labelledby="span-alert-kind-label">
              {#each SPAN_KINDS as k (k)}
                <button
                  type="button"
                  class="{toggleClass} {kinds.includes(k) ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:text-foreground'}"
                  aria-pressed={kinds.includes(k)}
                  onclick={() => (kinds = toggle(kinds, k))}
                >
                  {k.charAt(0) + k.slice(1).toLowerCase()}
                </button>
              {/each}
            </div>
          </div>
          <div class="min-w-0 space-y-1">
            <span class="text-sm font-medium leading-none" id="span-alert-status-label">Status</span>
            <div class="flex flex-wrap gap-1.5" role="group" aria-labelledby="span-alert-status-label">
              {#each STATUS_OPTIONS as s (s)}
                <button
                  type="button"
                  class="{toggleClass} {statuses.includes(s) ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:text-foreground'}"
                  aria-pressed={statuses.includes(s)}
                  onclick={() => (statuses = toggle(statuses, s))}
                >
                  {s}
                </button>
              {/each}
            </div>
          </div>
        </div>

        <div class="grid gap-3 sm:grid-cols-2">
          <div class="min-w-0 space-y-1">
            <Label for="span-alert-min-duration">Minimum duration (ms)</Label>
            <Input id="span-alert-min-duration" class="max-md:h-11" type="number" min="0" step="any" bind:value={minDurationText} />
          </div>
          <div class="min-w-0 space-y-1">
            <Label for="span-alert-max-duration">Maximum duration (ms)</Label>
            <Input id="span-alert-max-duration" class="max-md:h-11" type="number" min="0" step="any" bind:value={maxDurationText} />
          </div>
        </div>
        {#if reason('duration')}<p class="text-xs text-destructive-text" role="alert">{reason('duration')}</p>{/if}
        {#if longMinDuration}
          <p class="text-xs text-warning-text" role="status" data-testid="long-span-warning">
            The minimum duration is longer than the window, so spans this long are mostly never seen. Choose a longer
            window.
          </p>
        {/if}
      </fieldset>

      <div class="min-w-0 space-y-1" data-testid="span-group-by">
        <Label>Group by</Label>
        <GroupByPicker value={groupBy} {loadKeys} onChange={(next) => (groupBy = next)} />
        {#if reason('groupBy')}<p class="text-xs text-destructive-text" role="alert">{reason('groupBy')}</p>{/if}
      </div>

      <div class="min-w-0 space-y-1">
        <Label>Notification destinations</Label>
        <ChannelSelector
          selectedIds={channelIds}
          onSelectionChange={(ids) => (channelIds = ids)}
          placeholder="Select destinations..."
        />
        <WillNotify eventType="alert" projectId={effectiveProjectId} {channelIds} />
      </div>
    </form>

    <Dialog.Footer class="shrink-0 gap-2 border-t px-6 py-3 max-sm:flex-col-reverse">
      <Button type="button" variant="outline" class="max-md:h-11" onclick={() => (open = false)}>Cancel</Button>
      <Button type="button" class="max-md:h-11" disabled={saving} onclick={save}>
        {editing ? 'Save changes' : 'Create alert'}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
