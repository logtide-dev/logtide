<script lang="ts">
  import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '$lib/components/ui/dialog';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import Spinner from '$lib/components/Spinner.svelte';
  import * as Alert from '$lib/components/ui/alert';
  import Plus from '@lucide/svelte/icons/plus';
  import Copy from '@lucide/svelte/icons/copy';
  import Check from '@lucide/svelte/icons/check';
  import { copyToClipboard } from '$lib/utils/clipboard';
  import { BrandIcon } from '$lib/components/brand';
  import { getApiUrl } from '$lib/config';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Textarea } from '$lib/components/ui/textarea';
  import type {
    CreateReceiverResponse,
    ReceiverAdapterType,
    ReceiverFieldMapping,
    ReceiverIncidentSettings,
    ReceiverOutput,
    ReceiverTestInput,
    ReceiverTestResult,
  } from '$lib/api/receivers';

  interface Props {
    onSubmit: (data: {
      name: string;
      adapterType: ReceiverAdapterType;
      fieldMapping?: ReceiverFieldMapping | null;
      incidentSettings?: ReceiverIncidentSettings | null;
      minLevel?: number | null;
    }) => Promise<CreateReceiverResponse>;
    onTest?: (input: ReceiverTestInput) => Promise<ReceiverTestResult>;
    open?: boolean;
  }

  let { onSubmit, onTest, open = $bindable(false) }: Props = $props();

  const ADAPTER_OPTIONS: { value: ReceiverAdapterType; label: string; description: string }[] = [
    {
      value: 'github',
      label: 'GitHub',
      description: 'Workflow runs and deployment status events from GitHub webhooks.'
    },
    {
      value: 'uptime',
      label: 'Uptime',
      description: 'Downtime and recovery alerts from Uptime Robot or Better Stack.'
    },
    {
      value: 'odoo',
      label: 'Odoo',
      description: 'Record changes from Odoo 17+ Automated Actions (Send Webhook Notification).'
    },
    {
      value: 'grafana',
      label: 'Grafana',
      description: 'Alerts from a webhook contact point.'
    },
    {
      value: 'alertmanager',
      label: 'Alertmanager',
      description: 'Alerts from a Prometheus Alertmanager webhook.'
    },
    {
      value: 'wazuh',
      label: 'Wazuh',
      description: 'Alerts of Wazuh 4.x as logs and detections.'
    },
    {
      value: 'generic',
      label: 'Generic JSON',
      description: 'Any JSON payload, with optional field mapping to log fields.'
    }
  ];

  let name = $state('');
  let adapterType = $state<ReceiverAdapterType>('generic');
  let mapMessage = $state('');
  let mapLevel = $state('');
  let mapService = $state('');
  let mapTimestamp = $state('');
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

  let chosenOutput = $state<ReceiverOutput | null>(null);
  let notify = $state(false);
  let paths = $state({ title: '', key: '', status: '', severity: '', entity: '', link: '' });
  let sample = $state('');
  let testing = $state(false);
  let testError = $state('');
  let testResult = $state<ReceiverTestResult | null>(null);
  let minLevel = $state('7');
  let chosenLevel = $derived(
    adapterType === 'wazuh' && /^\s*(\d|1[0-6])\s*$/.test(String(minLevel)) ? Number(minLevel) : null
  );
  let badLevel = $derived(adapterType === 'wazuh' && chosenLevel === null);

  let canOpenIncidents = $derived(['grafana', 'alertmanager', 'generic'].includes(adapterType));
  // Monitoring tools are there for incidents; a generic receiver keeps producing logs.
  let output = $derived<ReceiverOutput>(chosenOutput ?? (adapterType === 'generic' ? 'logs' : 'incidents'));
  let opensIncidents = $derived(canOpenIncidents && output !== 'logs');
  let missingPaths = $derived(
    opensIncidents && adapterType === 'generic' && (!paths.title.trim() || !paths.key.trim())
  );

  function buildIncidentSettings(): ReceiverIncidentSettings | null {
    if (!canOpenIncidents) return null;
    if (!opensIncidents) return { output: 'logs' };
    const settings: ReceiverIncidentSettings = { output, notify };
    if (adapterType === 'generic') {
      const mapping = Object.fromEntries(
        Object.entries(paths).map(([k, v]) => [k, v.trim()]).filter(([, v]) => v)
      );
      settings.mapping = mapping as unknown as ReceiverIncidentSettings['mapping'];
    }
    return settings;
  }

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
        fieldMapping: buildFieldMapping(),
        incidentSettings: buildIncidentSettings(),
        minLevel: chosenLevel,
        payload: payload as Record<string, unknown>
      });
    } catch (e) {
      testError = e instanceof Error ? e.message : 'Could not try the message';
    } finally {
      testing = false;
    }
  }

  let submitting = $state(false);
  let error = $state('');
  let created = $state<CreateReceiverResponse | null>(null);
  let copied = $state(false);
  let apiUrlValue = $state('http://localhost:8080');

  $effect(() => {
    apiUrlValue = getApiUrl() || window.location.origin;
  });

  let ingestUrl = $derived(created ? `${apiUrlValue}${created.ingestPath}` : '');

  function buildFieldMapping(): ReceiverFieldMapping | null {
    if (adapterType !== 'generic') return null;
    const mapping: ReceiverFieldMapping = {};
    if (mapMessage.trim()) mapping.message = mapMessage.trim();
    if (mapLevel.trim()) mapping.level = mapLevel.trim();
    if (mapService.trim()) mapping.service = mapService.trim();
    if (mapTimestamp.trim()) mapping.timestamp = mapTimestamp.trim();
    return Object.keys(mapping).length > 0 ? mapping : null;
  }

  async function handleSubmit(e: Event) {
    e.preventDefault();
    error = '';

    submitting = true;
    try {
      created = await onSubmit({
        name: name.trim(),
        adapterType,
        fieldMapping: buildFieldMapping(),
        incidentSettings: buildIncidentSettings(),
        minLevel: chosenLevel
      });
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not create the receiver';
    } finally {
      submitting = false;
    }
  }

  async function handleCopy() {
    if (!ingestUrl) return;

    const success = await copyToClipboard(ingestUrl);

    if (success) {
      copied = true;
      setTimeout(() => {
        copied = false;
      }, 2000);
    } else {
      error = 'Could not copy to the clipboard. Select the URL and copy it manually (Ctrl+C or Cmd+C).';
    }
  }

  function reset() {
    name = '';
    adapterType = 'generic';
    mapMessage = '';
    mapLevel = '';
    mapService = '';
    mapTimestamp = '';
    chosenOutput = null;
    notify = false;
    paths = { title: '', key: '', status: '', severity: '', entity: '', link: '' };
    sample = '';
    testError = '';
    testResult = null;
    minLevel = '7';
    error = '';
    created = null;
    copied = false;
  }

  function handleClose() {
    reset();
    open = false;
  }

  $effect(() => {
    if (!open) {
      reset();
    }
  });
</script>

<Dialog bind:open>
  <DialogContent class="sm:max-w-[600px] max-h-[90vh] overflow-y-auto">
    {#if !created}
      <DialogHeader>
        <DialogTitle>Create receiver</DialogTitle>
        <DialogDescription>
          Receivers receive events from other tools (GitHub, uptime checkers, Grafana, generic JSON) and store them as logs or open incidents.
        </DialogDescription>
      </DialogHeader>

      <form onsubmit={handleSubmit} class="space-y-4 py-4">
        <div class="space-y-2">
          <Label for="receiver-name">Name</Label>
          <Input
            id="receiver-name"
            type="text"
            placeholder="GitHub Actions - my-repo"
            bind:value={name}
            disabled={submitting}
            required
            autofocus
          />
          <p class="text-xs text-muted-foreground">
            Used as the default service name for generic events.
          </p>
        </div>

        <div class="space-y-2">
          <Label>Source type</Label>
          <div class="grid grid-cols-3 gap-3">
            {#each ADAPTER_OPTIONS as option (option.value)}
              <button
                type="button"
                class="rounded-md border p-3 text-left transition-colors {adapterType === option.value
                  ? 'border-primary bg-primary/5'
                  : 'border-input hover:border-primary/50'}"
                onclick={() => (adapterType = option.value)}
              >
                <div class="flex items-center gap-2 font-medium text-sm">
                  {#if option.value === 'github'}<BrandIcon brand="github" />{/if}
                  {option.label}
                </div>
                <div class="text-xs text-muted-foreground mt-1">{option.description}</div>
              </button>
            {/each}
          </div>
        </div>

        {#if adapterType === 'generic'}
          <div class="space-y-2">
            <Label>
              Field mapping
              <span class="text-muted-foreground font-normal">(optional, dot paths into the payload)</span>
            </Label>
            <div class="grid grid-cols-2 gap-3">
              <div class="space-y-1">
                <Label for="map-message" class="text-xs font-normal text-muted-foreground">Message path</Label>
                <Input id="map-message" type="text" placeholder="error.message" bind:value={mapMessage} disabled={submitting} />
              </div>
              <div class="space-y-1">
                <Label for="map-level" class="text-xs font-normal text-muted-foreground">Level path</Label>
                <Input id="map-level" type="text" placeholder="severity" bind:value={mapLevel} disabled={submitting} />
              </div>
              <div class="space-y-1">
                <Label for="map-service" class="text-xs font-normal text-muted-foreground">Service path</Label>
                <Input id="map-service" type="text" placeholder="source.app" bind:value={mapService} disabled={submitting} />
              </div>
              <div class="space-y-1">
                <Label for="map-timestamp" class="text-xs font-normal text-muted-foreground">Timestamp path</Label>
                <Input id="map-timestamp" type="text" placeholder="ts" bind:value={mapTimestamp} disabled={submitting} />
              </div>
            </div>
            <p class="text-xs text-muted-foreground">
              Unmapped fields fall back to sensible defaults. The full payload is always kept in metadata.
            </p>
          </div>
        {/if}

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
              <div class="grid grid-cols-2 gap-3">
                {#each INCIDENT_FIELDS as field (field.name)}
                  <div class="space-y-1">
                    <Label for="incident-{field.name}" class="text-xs font-normal text-muted-foreground">{field.label}</Label>
                    <Input id="incident-{field.name}" type="text" placeholder={field.placeholder} bind:value={paths[field.name]} disabled={submitting} />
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
          <div class="space-y-1">
            <Label for="receiver-min-level">Lowest level that is a detection</Label>
            <Input id="receiver-min-level" type="number" min="0" max="16" bind:value={minLevel} disabled={submitting} />
            <p class="text-xs text-muted-foreground">
              From 0 to 16, 7 by default. Lower alerts and configuration assessment results are kept as logs.
            </p>
          </div>
        {/if}

        {#if onTest && (canOpenIncidents || adapterType === 'wazuh')}
          <div class="space-y-2">
            <Label for="receiver-sample">Try a message <span class="text-muted-foreground font-normal">(optional, nothing is saved)</span></Label>
            <Textarea id="receiver-sample" rows={4} class="font-mono text-xs" placeholder={'Paste the JSON the tool sends'} bind:value={sample} />
            <Button type="button" variant="outline" onclick={handleTest} disabled={testing || !sample.trim() || missingPaths || badLevel}>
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

        {#if error}
          <div class="text-sm text-destructive-text bg-destructive/10 p-3 rounded-md">
            {error}
          </div>
        {/if}

        <DialogFooter>
          <Button type="button" variant="outline" onclick={handleClose} disabled={submitting}>
            Cancel
          </Button>
          <Button type="submit" disabled={submitting || !name.trim() || missingPaths || badLevel} class="gap-2">
            {#if submitting}
              <Spinner size="sm" />
              Creating...
            {:else}
              <Plus class="w-4 h-4" />
              Create receiver
            {/if}
          </Button>
        </DialogFooter>
      </form>
    {:else}
      <DialogHeader>
        <DialogTitle>Receiver created</DialogTitle>
        <DialogDescription>Point the external system at this URL to start receiving events.</DialogDescription>
      </DialogHeader>

      <div class="space-y-4 py-4">
        <Alert.Root variant="destructive">
          <Alert.Title>Save this URL now</Alert.Title>
          <Alert.Description>
            The URL contains the receiver token and is the only credential the external system needs.
            This is the only time it will be shown. If you lose it, delete the receiver and create a new one.
          </Alert.Description>
        </Alert.Root>

        <div class="space-y-2">
          <Label>Webhook URL</Label>
          <div class="flex gap-2 items-start">
            <div class="flex-1 min-w-0">
              <div class="font-mono text-xs bg-muted border border-input rounded-md px-3 py-2 break-all select-all cursor-text overflow-x-auto">
                {ingestUrl}
              </div>
            </div>
            <Button variant="outline" onclick={handleCopy} class="gap-2 shrink-0">
              {#if copied}
                <Check class="w-4 h-4" />
                Copied
              {:else}
                <Copy class="w-4 h-4" />
                Copy
              {/if}
            </Button>
          </div>
        </div>

        <div class="bg-muted p-3 rounded-md space-y-1">
          <p class="text-xs font-medium">Usage example:</p>
          <pre class="text-xs text-muted-foreground overflow-x-auto whitespace-pre-wrap break-all"><code>curl -X POST {ingestUrl} \
  -H "Content-Type: application/json" \
  -d '{`{"message": "deploy finished"}`}'</code></pre>
        </div>
      </div>

      <DialogFooter>
        <Button onclick={handleClose} class="gap-2">Done</Button>
      </DialogFooter>
    {/if}
  </DialogContent>
</Dialog>
