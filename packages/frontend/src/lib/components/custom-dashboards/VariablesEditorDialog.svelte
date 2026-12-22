<!--
  Edit the dashboard variables (edit mode): add, remove, rename, label, type
  (attribute or project), attribute scope + key (with autocomplete), optional
  metric and default.
  Saving hands the new list to onSave; the dashboard is saved with its panels.
-->
<script lang="ts">
  import {
    DASHBOARD_MAX_VARIABLES,
    type DashboardVariable,
    type MetricAttrScope,
  } from '@logtide/shared';
  import * as Dialog from '$lib/components/ui/dialog';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import { SelectField } from '$lib/components/ui/select';
  import AutocompleteInput from '$lib/components/metrics/v2/AutocompleteInput.svelte';
  import { metricsV2API, type MetricsV2API } from '$lib/api/metrics-v2';
  import Plus from '@lucide/svelte/icons/plus';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import { validateVariables } from './variables-editor';
  import { loadOrgProjects, type ProjectOption } from './org-projects';

  type LookupApi = Pick<MetricsV2API, 'getAttributes'>;

  interface Props {
    open: boolean;
    variables: DashboardVariable[];
    organizationId: string;
    projectId?: string | null;
    onSave: (variables: DashboardVariable[]) => void;
    onOpenChange: (open: boolean) => void;
    api?: LookupApi;
  }

  let {
    open = $bindable(),
    variables,
    organizationId,
    projectId = null,
    onSave,
    onOpenChange,
    api = metricsV2API,
  }: Props = $props();

  let draft = $state<DashboardVariable[]>([]);

  const KINDS = [
    { value: 'attribute', label: 'Attribute values' },
    { value: 'project', label: 'Project' },
  ];

  let projects = $state<ProjectOption[]>([]);
  const hasProjectVariable = $derived(draft.some((v) => v.kind === 'project'));

  $effect(() => {
    if (!open || !hasProjectVariable || projects.length > 0) return;
    loadOrgProjects(organizationId)
      .then((list) => (projects = list))
      .catch(() => (projects = []));
  });

  function setKind(index: number, kind: string) {
    const v = draft[index];
    if (!v) return;
    const next: DashboardVariable =
      kind === 'project'
        ? { kind: 'project', name: v.name, label: v.label || 'Project', default: null }
        : { name: v.name, label: v.label, attr: { scope: 'resource', key: '' }, metricName: null, default: null };
    draft = draft.map((x, i) => (i === index ? next : x));
  }

  const SCOPES = [
    { value: 'resource', label: 'Resource attribute' },
    { value: 'metric', label: 'Metric attribute' },
  ];

  let keyOptions = $state<Record<string, string[]>>({});

  // Fresh copy each time the dialog opens, so Cancel discards edits.
  $effect(() => {
    if (open) {
      draft = JSON.parse(JSON.stringify(variables));
      keyOptions = {};
    }
  });

  const errors = $derived(validateVariables(draft));
  const canSave = $derived(errors.every((e) => e === null));

  function add() {
    if (draft.length >= DASHBOARD_MAX_VARIABLES) return;
    const taken = new Set(draft.map((v) => v.name));
    let n = 1;
    while (taken.has(`var${n}`)) n++;
    draft = [
      ...draft,
      { name: `var${n}`, label: '', attr: { scope: 'resource', key: '' }, metricName: null, default: null },
    ];
  }

  function remove(index: number) {
    draft = draft.filter((_, i) => i !== index);
  }

  function patch(index: number, change: Record<string, unknown>) {
    draft = draft.map((v, i) => (i === index ? ({ ...v, ...change } as DashboardVariable) : v));
  }

  async function loadKeys(index: number) {
    const v = draft[index];
    if (!v || v.kind === 'project') return;
    try {
      const keys = await api.getAttributes({
        organizationId,
        projectIds: projectId ? [projectId] : null,
        scope: v.attr.scope,
        metricName: v.metricName ?? undefined,
      });
      keyOptions = { ...keyOptions, [v.name + ':' + index]: keys };
    } catch {
      keyOptions = { ...keyOptions, [v.name + ':' + index]: [] };
    }
  }

  function handleSave() {
    if (!canSave) return;
    onSave(
      draft.map((v): DashboardVariable =>
        v.kind === 'project'
          ? { kind: 'project', name: v.name, label: v.label.trim() || v.name, default: v.default || null }
          : {
              name: v.name,
              label: v.label.trim() || v.name,
              attr: { scope: v.attr.scope, key: v.attr.key.trim() },
              metricName: v.metricName && v.metricName.trim() ? v.metricName.trim() : null,
              default: v.default && v.default.trim() ? v.default.trim() : null,
            }
      )
    );
    onOpenChange(false);
  }
</script>

<Dialog.Root bind:open onOpenChange={(o) => onOpenChange(o)}>
  <Dialog.Content class="max-w-2xl">
    <Dialog.Header>
      <Dialog.Title>Dashboard variables</Dialog.Title>
      <Dialog.Description>
        Variables add selectors above the panels. Use an attribute variable in a metrics panel filter as
        $name. A project variable scopes every panel that reads all projects.
      </Dialog.Description>
    </Dialog.Header>

    <div data-dialog-scroll-body class="space-y-4 py-2 max-h-[60vh] overflow-y-auto pr-1">
      {#if draft.length === 0}
        <p class="text-sm text-muted-foreground">No variables yet.</p>
      {/if}
      {#each draft as v, i (i)}
        <div class="rounded-lg border p-3 space-y-3" data-testid="variable-row">
          <div class="flex items-center justify-between gap-2">
            <span class="text-sm font-medium">
              {v.kind === 'project' ? 'Project variable' : 'Attribute variable'}
              <span class="ml-1 font-mono text-xs text-muted-foreground">${v.name}</span>
            </span>
            <Button
              variant="ghost"
              size="icon"
              class="h-8 w-8 text-muted-foreground hover:text-destructive-text"
              aria-label="Remove variable {v.name}"
              onclick={() => remove(i)}
            >
              <Trash2 class="w-4 h-4" />
            </Button>
          </div>

          <div class="grid grid-cols-1 sm:grid-cols-2 gap-x-3 gap-y-2">
            <div class="space-y-1">
              <span class="block text-xs text-muted-foreground">Name</span>
              <Input
                class="h-9"
                aria-label="Variable name"
                value={v.name}
                oninput={(e) => patch(i, { name: (e.currentTarget as HTMLInputElement).value })}
              />
            </div>
            <div class="space-y-1">
              <span class="block text-xs text-muted-foreground">Label</span>
              <Input
                class="h-9"
                aria-label="Variable label"
                value={v.label}
                placeholder={v.name}
                oninput={(e) => patch(i, { label: (e.currentTarget as HTMLInputElement).value })}
              />
            </div>
            <div class="space-y-1">
              <span class="block text-xs text-muted-foreground">Type</span>
              <SelectField
                aria-label="Variable type"
                value={v.kind === 'project' ? 'project' : 'attribute'}
                options={KINDS}
                onValueChange={(k) => setKind(i, k)}
              />
            </div>
            {#if v.kind === 'project'}
              <div class="space-y-1">
                <span class="block text-xs text-muted-foreground">Default (optional)</span>
                <SelectField
                  aria-label="Variable default"
                  value={v.default ?? ''}
                  options={[{ value: '', label: 'All projects' }, ...projects.map((p) => ({ value: p.id, label: p.name }))]}
                  onValueChange={(d) => patch(i, { default: d === '' ? null : d })}
                />
              </div>
            {:else}
              <div class="space-y-1">
                <span class="block text-xs text-muted-foreground">Attribute scope</span>
                <SelectField
                  aria-label="Attribute scope"
                  value={v.attr.scope}
                  options={SCOPES}
                  onValueChange={(s) => patch(i, { attr: { ...v.attr, scope: s as MetricAttrScope } })}
                />
              </div>
              <div class="space-y-1">
                <span class="block text-xs text-muted-foreground">Attribute key</span>
                <AutocompleteInput
                  class="w-full"
                  size="md"
                  ariaLabel="Attribute key"
                  placeholder="host.name"
                  value={v.attr.key}
                  options={(keyOptions[v.name + ':' + i] ?? []).map((k) => ({ value: k }))}
                  onOpen={() => loadKeys(i)}
                  onCommit={(k) => patch(i, { attr: { ...v.attr, key: k } })}
                />
              </div>
              <div class="space-y-1">
                <span class="block text-xs text-muted-foreground">Metric (optional)</span>
                <Input
                  class="h-9"
                  aria-label="Variable metric"
                  value={v.metricName ?? ''}
                  placeholder="Every metric"
                  oninput={(e) => patch(i, { metricName: (e.currentTarget as HTMLInputElement).value })}
                />
              </div>
              <div class="space-y-1 sm:col-span-2">
                <span class="block text-xs text-muted-foreground">Default (optional)</span>
                <Input
                  class="h-9"
                  aria-label="Variable default"
                  value={v.default ?? ''}
                  placeholder="All"
                  oninput={(e) => patch(i, { default: (e.currentTarget as HTMLInputElement).value })}
                />
              </div>
            {/if}
          </div>
          {#if errors[i]}
            <p class="text-xs text-destructive-text" role="alert">{errors[i]}</p>
          {/if}
        </div>
      {/each}

      <Button
        variant="outline"
        class="gap-2"
        onclick={add}
        disabled={draft.length >= DASHBOARD_MAX_VARIABLES}
      >
        <Plus class="w-4 h-4" />
        Add variable
      </Button>
    </div>

    <Dialog.Footer>
      <Button variant="ghost" onclick={() => onOpenChange(false)}>Cancel</Button>
      <Button onclick={handleSave} disabled={!canSave}>Apply</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
