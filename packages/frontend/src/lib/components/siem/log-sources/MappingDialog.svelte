<script lang="ts">
  import { untrack } from 'svelte';
  import {
    sigmaTuningAPI,
    type LogsourceTarget,
    type MappingImpact,
    type MappingSuggestion,
  } from '$lib/api/sigma-tuning';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { SelectField } from '$lib/components/ui/select';
  import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
  import Spinner from '$lib/components/Spinner.svelte';
  import { describeLogsource } from '../shared/plain-logsource';

  interface Props {
    open: boolean;
    organizationId: string;
    projects: Array<{ id: string; name: string }>;
    /** A proposal to confirm; without it, the user writes the mapping. */
    suggestion?: MappingSuggestion | null;
    onSaved: (created: string[]) => void;
  }

  let { open = $bindable(false), organizationId, projects, suggestion = null, onSaved }: Props = $props();

  const uid = $props.id();

  const PRESETS: Array<{ value: string; targets: LogsourceTarget[] }> = [
    { value: 'web', targets: [{ category: 'webserver' }] },
    { value: 'nginx', targets: [{ category: 'webserver' }, { service: 'nginx' }] },
    { value: 'apache', targets: [{ category: 'webserver' }, { service: 'apache' }] },
    { value: 'sshd', targets: [{ product: 'linux', service: 'sshd' }] },
    { value: 'auditd', targets: [{ product: 'linux', service: 'auditd' }] },
    { value: 'process', targets: [{ category: 'process_creation' }] },
    { value: 'cloudtrail', targets: [{ product: 'aws', service: 'cloudtrail' }] },
    { value: 'database', targets: [{ category: 'database' }] },
  ];
  const presetOptions = [
    ...PRESETS.map((p) => ({ value: p.value, label: p.targets.map(describeLogsource).join(' and ') })),
    { value: 'other', label: 'Something else' },
  ];
  const QUIET = [
    { value: '24', label: '24 hours (recommended)' },
    { value: '1', label: '1 hour' },
    { value: '0', label: 'No quiet period' },
  ];

  let pattern = $state('');
  let projectId = $state('');
  let preset = $state('web');
  let product = $state('');
  let category = $state('');
  let service = $state('');
  let quiet = $state('24');
  // What the last preview answered, and what it was asked about.
  let answer = $state<{ asked: string; impact?: MappingImpact; error?: string } | null>(null);
  let waitingFor = $state('');
  let saving = $state(false);
  let error = $state('');
  let sequence = 0;

  const targets = $derived.by<LogsourceTarget[]>(() => {
    if (suggestion) return suggestion.targets;
    if (preset !== 'other') return PRESETS.find((p) => p.value === preset)!.targets;
    const custom = {
      product: product.trim().toLowerCase(),
      category: category.trim().toLowerCase(),
      service: service.trim().toLowerCase(),
    };
    return custom.product || custom.category || custom.service ? [custom] : [];
  });
  const valid = $derived(pattern.trim().length > 0 && targets.length > 0);

  // A preview answers only for what is on screen now.
  const asked = $derived(JSON.stringify([pattern.trim(), projectId, targets]));
  const impact = $derived(answer?.asked === asked ? (answer.impact ?? null) : null);
  const previewError = $derived(answer?.asked === asked ? (answer.error ?? '') : '');
  const previewing = $derived(waitingFor === asked);

  $effect(() => {
    if (!open) return;
    untrack(() => {
      pattern = suggestion?.service ?? '';
      projectId = '';
      preset = 'web';
      product = category = service = '';
      quiet = '24';
      error = '';
      answer = null;
      waitingFor = '';
      // A proposal is shown with its effect straight away.
      if (suggestion) preview();
    });
  });

  const body = () => ({
    organizationId,
    projectId: projectId || null,
    servicePattern: pattern.trim(),
    targets,
  });

  async function preview() {
    if (!valid) return;
    const current = ++sequence;
    const about = asked;
    waitingFor = about;
    answer = null;
    try {
      const result = await sigmaTuningAPI.previewImpact(body());
      if (current === sequence) answer = { asked: about, impact: result };
    } catch (e) {
      if (current === sequence) {
        answer = { asked: about, error: e instanceof Error ? e.message : 'Could not preview the effect' };
      }
    } finally {
      if (current === sequence) waitingFor = '';
    }
  }

  async function save() {
    if (!valid || saving) return;
    saving = true;
    error = '';
    try {
      const res = await sigmaTuningAPI.createMappings({ ...body(), quietHours: Number(quiet) });
      open = false;
      onSaved(res.mappings.map((m) => m.id));
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not save the mapping';
    } finally {
      saving = false;
    }
  }

  const n = (value: number, one: string, many: string) =>
    `${value.toLocaleString('en-US')} ${value === 1 ? one : many}`;
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="max-w-2xl">
    <Dialog.Header>
      <Dialog.Title>{suggestion ? `Confirm what ${suggestion.service} sends` : 'Add a log source'}</Dialog.Title>
      <Dialog.Description>
        Rules written for this kind of logs will also read the services you name. No rule that fires today stops.
      </Dialog.Description>
    </Dialog.Header>

    <div data-dialog-scroll-body class="max-h-[60vh] space-y-4 overflow-y-auto py-2">
      {#if suggestion}
        <p class="text-sm">
          <span class="font-medium break-all">{suggestion.service}</span> looks like
          {targets.map(describeLogsource).join(' and ')},
          {suggestion.reason === 'fields' ? 'from the fields in its logs.' : 'from its name.'}
        </p>
      {:else}
        <div class="space-y-1">
          <Label for="{uid}-pattern">Service name</Label>
          <Input id="{uid}-pattern" bind:value={pattern} maxlength={200} aria-describedby="{uid}-pattern-help" />
          <p id="{uid}-pattern-help" class="text-xs text-muted-foreground">
            Use * for any text, for example nginx*.
          </p>
        </div>
        <div class="space-y-1">
          <Label for="{uid}-kind">What it sends</Label>
          <SelectField id="{uid}-kind" class="h-10 w-full" bind:value={preset} options={presetOptions} />
        </div>
        {#if preset === 'other'}
          <fieldset class="grid gap-3 sm:grid-cols-3">
            <legend class="mb-1 text-xs text-muted-foreground">
              The names a Sigma rule uses under "logsource". Fill at least one.
            </legend>
            <div class="space-y-1">
              <Label for="{uid}-product">Product</Label>
              <Input id="{uid}-product" bind:value={product} maxlength={64} />
            </div>
            <div class="space-y-1">
              <Label for="{uid}-category">Category</Label>
              <Input id="{uid}-category" bind:value={category} maxlength={64} />
            </div>
            <div class="space-y-1">
              <Label for="{uid}-service">Service</Label>
              <Input id="{uid}-service" bind:value={service} maxlength={64} />
            </div>
          </fieldset>
        {/if}
      {/if}

      {#if projects.length > 1}
        <div class="space-y-1">
          <Label for="{uid}-project">Project</Label>
          <SelectField
            id="{uid}-project"
            class="h-10 w-full"
            bind:value={projectId}
            options={[{ value: '', label: 'All projects' }, ...projects.map((p) => ({ value: p.id, label: p.name }))]}
          />
        </div>
      {/if}

      <div class="space-y-1">
        <Label for="{uid}-quiet">Quiet period</Label>
        <SelectField id="{uid}-quiet" class="h-10 w-full" bind:value={quiet} options={QUIET} />
        <p class="text-xs text-muted-foreground">
          While quiet, the rules this wakes record what they find but open no incident and notify nobody.
        </p>
      </div>

      <section aria-live="polite" class="space-y-2 rounded-md border p-3 text-sm">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="font-medium">What would change</h3>
          <Button variant="outline" size="sm" disabled={!valid || previewing} onclick={preview}>
            {impact ? 'Preview again' : 'Preview'}
          </Button>
        </div>
        {#if previewing}
          <p class="flex items-center gap-2 text-muted-foreground">
            <Spinner size="sm" /> Reading the logs of the last 7 days
          </p>
        {:else if previewError}
          <p role="alert" class="text-destructive-text">{previewError}</p>
        {:else if impact}
          <p>
            {n(impact.rulesWoken, 'active rule wakes up', 'active rules wake up')}.
            {n(impact.detections, 'detection', 'detections')} would have been recorded in
            {n(impact.sampleLogs, 'log', 'logs')} from {n(impact.services.length, 'service', 'services')} over the
            last 7 days.
          </p>
          {#if impact.notEvaluated}
            <p role="alert" class="text-warning-text">
              Some rules are too expensive to run on every log: they were fully tried on
              {(impact.sampleLogs - impact.notEvaluated).toLocaleString('en-US')} of
              {impact.sampleLogs.toLocaleString('en-US')} logs, so these numbers are not complete.
              {impact.evaluationError}
            </p>
          {/if}
          {#if impact.services.length === 0}
            <p class="text-muted-foreground">No service with logs in the last 7 days has this name.</p>
          {/if}
          {#if impact.truncated}
            <p class="text-muted-foreground">Only part of the logs could be read, so the real numbers may be higher.</p>
          {/if}
          {#if impact.byRule.length > 0}
            <ul class="max-h-48 space-y-1 overflow-y-auto">
              {#each impact.byRule as r (r.ruleId)}
                <li class="flex flex-wrap items-center gap-2">
                  <SeverityBadge kind="severity" value={r.level} />
                  <a href="/dashboard/security/rules/{r.ruleId}" class="min-w-0 flex-1 underline-offset-2 hover:underline">
                    {r.title}
                  </a>
                  <span class="tabular-nums">{r.count.toLocaleString('en-US')}</span>
                </li>
              {/each}
            </ul>
          {/if}
        {:else}
          <p class="text-muted-foreground">Preview to see which rules wake up. Nothing is saved.</p>
        {/if}
      </section>

      {#if error}
        <p role="alert" class="text-sm text-destructive-text">{error}</p>
      {/if}
    </div>

    <Dialog.Footer>
      <Button variant="outline" onclick={() => (open = false)} disabled={saving}>Cancel</Button>
      <Button onclick={save} disabled={!valid || saving}>
        {#if saving}<Spinner size="sm" class="mr-2" />{/if}
        {suggestion ? 'Confirm' : 'Add'}
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
