<script lang="ts">
  import WazuhSetup from './WazuhSetup.svelte';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Textarea } from '$lib/components/ui/textarea';
  import type {
    ReceiverAdapterType,
    ReceiverFieldMapping,
    ReceiverIncidentSettings,
    ReceiverOutput,
    ReceiverTestInput,
    ReceiverTestResult,
  } from '$lib/api/receivers';
  import type { ReceiverChoices } from './options';

  /** What a receiver does besides storing logs, shared by the create and edit dialogs. */
  interface Props {
    adapterType: ReceiverAdapterType;
    name?: string;
    fieldMapping?: ReceiverFieldMapping | null;
    /** What the receiver has now; nothing when it is being created. */
    current?: { incidentSettings?: ReceiverIncidentSettings | null; minLevel?: number | null };
    onTest?: (input: ReceiverTestInput) => Promise<ReceiverTestResult>;
    disabled?: boolean;
    choices?: ReceiverChoices;
  }

  let {
    adapterType,
    name = '',
    fieldMapping = null,
    current,
    onTest,
    disabled = false,
    choices = $bindable(),
  }: Props = $props();

  const OUTPUT_OPTIONS: { value: ReceiverOutput; label: string }[] = [
    { value: 'logs', label: 'Logs' },
    { value: 'incidents', label: 'Incidents' },
    { value: 'both', label: 'Logs and incidents' }
  ];
  const INCIDENT_FIELDS = [
    { name: 'title', label: 'Title path', placeholder: 'alert.name' },
    { name: 'key', label: 'Key path', placeholder: 'alert.id' },
    { name: 'status', label: 'Status path', placeholder: 'alert.status' },
    { name: 'severity', label: 'Severity path', placeholder: 'alert.severity' },
    { name: 'entity', label: 'Host path', placeholder: 'alert.host' },
    { name: 'link', label: 'Link path', placeholder: 'alert.url' }
  ] as const;

  // The dialogs mount this anew each time they open, so the first values are enough.
  // svelte-ignore state_referenced_locally
  const saved = current?.incidentSettings;
  // svelte-ignore state_referenced_locally
  const savedLevel = current?.minLevel;
  // svelte-ignore state_referenced_locally
  const isNew = !current;

  let chosenOutput = $state<ReceiverOutput | null>(saved?.output ?? null);
  let notify = $state(saved?.notify ?? false);
  let paths = $state(
    Object.fromEntries(INCIDENT_FIELDS.map((f) => [f.name, saved?.mapping?.[f.name] ?? ''])) as Record<
      (typeof INCIDENT_FIELDS)[number]['name'],
      string
    >
  );
  let minLevel = $state(String(savedLevel ?? 7));
  let sample = $state('');
  let testing = $state(false);
  let testError = $state('');
  let testResult = $state<ReceiverTestResult | null>(null);

  let canOpenIncidents = $derived(['grafana', 'alertmanager', 'generic'].includes(adapterType));
  // A new monitoring receiver is there for incidents; the others, and the saved ones, keep producing logs.
  let output = $derived<ReceiverOutput>(
    chosenOutput ?? (isNew && adapterType !== 'generic' ? 'incidents' : 'logs')
  );
  let opensIncidents = $derived(canOpenIncidents && output !== 'logs');
  let chosenLevel = $derived(
    adapterType === 'wazuh' && /^\s*(\d|1[0-6])\s*$/.test(String(minLevel)) ? Number(minLevel) : null
  );
  let incomplete = $derived(
    (adapterType === 'wazuh' && chosenLevel === null) ||
      (opensIncidents && adapterType === 'generic' && (!paths.title.trim() || !paths.key.trim()))
  );

  function incidentSettings(): ReceiverIncidentSettings | null {
    if (!canOpenIncidents) return null;
    if (!opensIncidents) return { output: 'logs' };
    const settings: ReceiverIncidentSettings = { output, notify };
    if (adapterType === 'generic') {
      // What the form does not show (severity map, resolved values) stays.
      const mapping: Record<string, unknown> = { ...saved?.mapping };
      for (const [field, path] of Object.entries(paths)) {
        if (path.trim()) mapping[field] = path.trim();
        else delete mapping[field];
      }
      settings.mapping = mapping as unknown as ReceiverIncidentSettings['mapping'];
    }
    return settings;
  }

  $effect(() => {
    choices = { incidentSettings: incidentSettings(), minLevel: chosenLevel, incomplete };
  });

  async function handleTest() {
    if (!onTest) return;
    testError = '';
    testResult = null;
    let payload: unknown;
    try {
      payload = JSON.parse(sample);
    } catch {
      testError = 'The message is not valid JSON.';
      return;
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      testError = 'The message must be a JSON object.';
      return;
    }
    testing = true;
    try {
      testResult = await onTest({
        name: name.trim(),
        adapterType,
        fieldMapping,
        incidentSettings: incidentSettings(),
        minLevel: chosenLevel,
        payload: payload as Record<string, unknown>
      });
    } catch (e) {
      testError = e instanceof Error ? e.message : 'Could not try the message';
    } finally {
      testing = false;
    }
  }
</script>

{#if canOpenIncidents}
  <div class="space-y-2">
    <Label>What it creates</Label>
    <div class="flex flex-wrap gap-2">
      {#each OUTPUT_OPTIONS as option (option.value)}
        <button
          type="button"
          class="rounded-md border px-3 py-1.5 text-sm transition-colors {output === option.value
            ? 'border-primary bg-primary/5'
            : 'border-input hover:border-primary/50'}"
          aria-pressed={output === option.value}
          onclick={() => (chosenOutput = option.value)}
        >
          {option.label}
        </button>
      {/each}
    </div>
  </div>
{/if}

{#if opensIncidents}
  {#if adapterType === 'generic'}
    <div class="space-y-2">
      <Label>Incident fields <span class="text-muted-foreground font-normal">(title and key are required)</span></Label>
      <div class="grid grid-cols-1 gap-3 sm:grid-cols-2">
        {#each INCIDENT_FIELDS as field (field.name)}
          <div class="space-y-1">
            <Label for="incident-{field.name}" class="text-xs font-normal text-muted-foreground">{field.label}</Label>
            <Input id="incident-{field.name}" type="text" placeholder={field.placeholder} bind:value={paths[field.name]} {disabled} />
          </div>
        {/each}
      </div>
      <p class="text-xs text-muted-foreground">Messages with the same key update the same incident.</p>
    </div>
  {/if}
  <div class="flex items-start gap-2">
    <Checkbox id="receiver-notify" checked={notify} onCheckedChange={(v) => (notify = v === true)} />
    <div>
      <Label for="receiver-notify" class="font-normal">Notify when an incident opens</Label>
      <p class="text-xs text-muted-foreground">Off by default: the source usually tells people already.</p>
    </div>
  </div>
{/if}

{#if adapterType === 'wazuh'}
  <WazuhSetup />
  <div class="space-y-1">
    <Label for="receiver-min-level">Lowest level that is a detection</Label>
    <Input id="receiver-min-level" type="number" min="0" max="16" bind:value={minLevel} {disabled} />
    <p class="text-xs text-muted-foreground">
      From 0 to 16, 7 by default. Lower alerts and configuration assessment results are kept as logs.
    </p>
    <p class="text-xs text-muted-foreground">
      File integrity alerts below high open no incident alone, and without a public address are not added up with other alerts.
    </p>
  </div>
{/if}

{#if onTest && (canOpenIncidents || adapterType === 'wazuh')}
  <div class="space-y-2">
    <Label for="receiver-sample">Try a message <span class="text-muted-foreground font-normal">(optional, nothing is saved)</span></Label>
    <Textarea id="receiver-sample" rows={4} class="font-mono text-xs" placeholder={'Paste the JSON the tool sends'} bind:value={sample} />
    <Button type="button" variant="outline" onclick={handleTest} disabled={testing || !sample.trim() || incomplete}>
      {testing ? 'Trying...' : 'Try it'}
    </Button>
    {#if testError}
      <p class="text-sm text-destructive-text">{testError}</p>
    {/if}
    {#if testResult}
      <div class="rounded-md border border-border p-3 text-sm space-y-2" role="status">
        {#if testResult.skipped}
          <p>Nothing would happen: {testResult.skipped}</p>
        {:else}
          <p>{testResult.logCount} {testResult.logCount === 1 ? 'log' : 'logs'}, {testResult.incidents.length} {testResult.incidents.length === 1 ? 'incident' : 'incidents'}</p>
          {#each testResult.detections ?? [] as detection (detection.externalRuleId)}
            <p class="break-words">Detection: {detection.title}, severity {detection.severity}</p>
          {/each}
          {#each testResult.incidents as incident (incident.key)}
            <div class="space-y-1 break-words">
              <p class="font-medium">{incident.title}</p>
              <p class="text-xs text-muted-foreground">
                {incident.status === 'resolved' ? 'Resolves' : 'Opens or updates'}, severity {incident.severity}{incident.entity ? `, ${incident.entity.type} ${incident.entity.value}` : ''}
              </p>
              <p class="text-xs text-muted-foreground">Key: {incident.key}</p>
              {#if incident.link}
                <p class="text-xs text-muted-foreground">Link: {incident.link}</p>
              {/if}
            </div>
          {/each}
          {#each testResult.logs as log, i (i)}
            <p class="font-mono text-xs break-words">{log.level} {log.service}: {log.message}</p>
          {/each}
        {/if}
      </div>
    {/if}
  </div>
{/if}
