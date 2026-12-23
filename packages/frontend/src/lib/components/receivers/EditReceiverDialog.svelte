<script lang="ts">
  import { untrack } from 'svelte';
  import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '$lib/components/ui/dialog';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import { SelectField } from '$lib/components/ui/select';
  import Spinner from '$lib/components/Spinner.svelte';
  import { formatTimestamp } from '$lib/utils/datetime';
  import {
    receiversAPI,
    type MappingTestResult,
    type Receiver,
    type ReceiverEvent,
    type ReceiverFieldMapping,
    type ReceiverPatch,
    type ReceiverTestInput,
    type ReceiverTestResult,
  } from '$lib/api/receivers';
  import ReceiverOptions from './ReceiverOptions.svelte';
  import { hasReceiverOptions, type ReceiverChoices } from './options';
  import Notice from '$lib/components/app/Notice.svelte';

  interface Props {
    projectId: string;
    /** The receiver being edited; the dialog is open while there is one. */
    receiver: Receiver | null;
    /** Only what was changed, with the values the dialog opened with. */
    onSubmit: (patch: ReceiverPatch & { expected: ReceiverPatch }) => Promise<void>;
    /** Tries a pasted message; nothing is saved. */
    onTest?: (input: ReceiverTestInput) => Promise<ReceiverTestResult>;
    onClose: () => void;
  }

  let { projectId, receiver, onSubmit, onTest, onClose }: Props = $props();

  const PATHS = [
    { key: 'message', label: 'Message path', placeholder: 'error.message' },
    { key: 'level', label: 'Level path', placeholder: 'severity' },
    { key: 'service', label: 'Service path', placeholder: 'source.app' },
    { key: 'timestamp', label: 'Timestamp path', placeholder: 'ts' },
  ] as const;
  type PathKey = (typeof PATHS)[number]['key'];

  let name = $state('');
  let paths = $state<Record<PathKey, string>>({ message: '', level: '', service: '', timestamp: '' });
  let events = $state<ReceiverEvent[]>([]);
  let eventsState = $state<'loading' | 'ready' | 'error'>('loading');
  let eventId = $state('');
  let testing = $state(false);
  let tested = $state<{ inputs: string; result: MappingTestResult } | null>(null);
  let submitting = $state(false);
  let error = $state('');

  let choices = $state<ReceiverChoices>();
  /** What the options said when the dialog opened, to write them only if they were changed. */
  let opened = $state.raw<{ id: string; incidents: string; minLevel: number | null } | null>(null);

  const generic = $derived(receiver?.adapterType === 'generic');
  const withOptions = $derived(receiver !== null && hasReceiverOptions(receiver.adapterType));

  $effect(() => {
    if (!receiver) opened = null;
    else if (choices && opened?.id !== receiver.id) {
      opened = { id: receiver.id, incidents: JSON.stringify(choices.incidentSettings), minLevel: choices.minLevel };
    }
  });

  $effect(() => {
    const current = receiver;
    const project = projectId;
    untrack(() => {
      name = current?.name ?? '';
      for (const { key } of PATHS) paths[key] = current?.fieldMapping?.[key] ?? '';
      events = [];
      eventId = '';
      tested = null;
      error = '';
      choices = undefined;
      if (current?.adapterType === 'generic') void loadEvents(project, current.id);
    });
  });

  async function loadEvents(project: string, id: string) {
    eventsState = 'loading';
    try {
      const response = await receiversAPI.listEvents(project, id, 20);
      if (receiver?.id !== id) return;
      events = response.events;
      eventId = events[0]?.id ?? '';
      eventsState = 'ready';
    } catch {
      if (receiver?.id === id) eventsState = 'error';
    }
  }

  // Level map and defaults have no inputs here (they are set through the API): they are kept.
  const mapping = $derived.by((): ReceiverFieldMapping | null => {
    const { levelMap, defaults } = receiver?.fieldMapping ?? {};
    const next: ReceiverFieldMapping = { ...(levelMap && { levelMap }), ...(defaults && { defaults }) };
    for (const { key } of PATHS) {
      if (paths[key].trim()) next[key] = paths[key].trim();
    }
    return Object.keys(next).length > 0 ? next : null;
  });

  // A result is shown only while what it was made from is still on screen.
  const inputs = $derived(JSON.stringify([receiver?.id, eventId, mapping, name.trim()]));
  const result = $derived(tested?.inputs === inputs ? tested.result : null);
  const selected = $derived(events.find((e) => e.id === eventId) ?? null);
  const eventOptions = $derived(
    events.map((e) => ({ value: e.id, label: `${formatTimestamp(e.receivedAt)} (${e.status})` }))
  );

  async function test() {
    if (!receiver || !eventId || testing) return;
    const made = inputs;
    testing = true;
    error = '';
    try {
      const answer = await receiversAPI.testMapping(projectId, receiver.id, {
        eventId,
        fieldMapping: mapping,
        ...(name.trim() && { name: name.trim() }),
      });
      tested = { inputs: made, result: answer };
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not test the mapping';
    } finally {
      testing = false;
    }
  }

  async function handleSubmit(e: Event) {
    e.preventDefault();
    if (submitting || !name.trim() || !receiver) return;
    // What was not edited here is not written, so a change made elsewhere stays.
    const pathsChanged = generic && PATHS.some(({ key }) => paths[key].trim() !== (receiver?.fieldMapping?.[key] ?? ''));
    const wazuh = receiver.adapterType === 'wazuh';
    const incidentsChanged =
      withOptions && !wazuh && !!choices && !!opened && JSON.stringify(choices.incidentSettings) !== opened.incidents;
    const levelChanged = wazuh && !!choices && !!opened && choices.minLevel !== opened.minLevel;
    const patch: ReceiverPatch = {
      ...(name.trim() !== receiver.name && { name: name.trim() }),
      ...(pathsChanged && { fieldMapping: mapping }),
      ...(incidentsChanged && { incidentSettings: choices?.incidentSettings ?? null }),
      ...(levelChanged && { minLevel: choices?.minLevel ?? null }),
    };
    if (Object.keys(patch).length === 0) {
      onClose();
      return;
    }
    submitting = true;
    error = '';
    try {
      await onSubmit({
        ...patch,
        expected: {
          name: receiver.name,
          fieldMapping: receiver.fieldMapping,
          ...(incidentsChanged && { incidentSettings: receiver.incidentSettings ?? null }),
          ...(levelChanged && { minLevel: receiver.minLevel ?? null }),
        },
      });
      onClose();
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not update the receiver';
    } finally {
      submitting = false;
    }
  }
</script>

<Dialog open={receiver !== null} onOpenChange={(open) => !open && onClose()}>
  <DialogContent class="sm:max-w-[600px] max-h-[90vh] overflow-y-auto">
    <DialogHeader>
      <DialogTitle>Edit receiver</DialogTitle>
      <DialogDescription>
        The webhook URL stays the same. Changes apply to events processed from now on; logs already
        stored do not change.
      </DialogDescription>
    </DialogHeader>

    <form onsubmit={handleSubmit} class="space-y-4 py-4">
      <div class="space-y-2">
        <Label for="edit-receiver-name">Name</Label>
        <Input id="edit-receiver-name" type="text" bind:value={name} disabled={submitting} required maxlength={100} />
      </div>

      {#if generic}
        <fieldset class="min-w-0 space-y-2">
          <legend class="text-sm font-medium">
            Field mapping <span class="text-muted-foreground font-normal">(dot paths into the payload)</span>
          </legend>
          <div class="grid gap-3 sm:grid-cols-2">
            {#each PATHS as path (path.key)}
              <div class="space-y-1">
                <Label for="edit-map-{path.key}" class="text-xs font-normal text-muted-foreground">{path.label}</Label>
                <Input
                  id="edit-map-{path.key}"
                  type="text"
                  placeholder={path.placeholder}
                  bind:value={paths[path.key]}
                  disabled={submitting}
                />
              </div>
            {/each}
          </div>
          {#if receiver?.fieldMapping?.levelMap || receiver?.fieldMapping?.defaults}
            <p class="text-xs text-muted-foreground">The level map and defaults set through the API are kept.</p>
          {/if}
        </fieldset>

        <div class="space-y-3 rounded-md border border-border p-3">
          <p class="text-sm font-medium">Try it on a past event</p>
          {#if eventsState === 'loading'}
            <p class="text-sm text-muted-foreground" role="status">Loading events...</p>
          {:else if eventsState === 'error'}
            <p class="text-sm text-destructive-text" role="alert">Could not load the past events.</p>
          {:else if events.length === 0}
            <p class="text-sm text-muted-foreground">No events received yet, so there is nothing to try it on.</p>
          {:else}
            <div class="space-y-1">
              <Label for="edit-test-event" class="text-xs font-normal text-muted-foreground">Event</Label>
              <SelectField id="edit-test-event" class="w-full" bind:value={eventId} options={eventOptions} />
            </div>
            {#if selected}
              <pre class="max-h-40 overflow-auto rounded-md bg-muted p-2 text-xs" aria-label="Event payload">{JSON.stringify(selected.rawPayload, null, 2)}</pre>
            {/if}
            <Button type="button" variant="outline" onclick={test} disabled={testing || !eventId} class="gap-2">
              {#if testing}<Spinner size="sm" />{/if}
              Test mapping
            </Button>
            <p class="text-xs text-muted-foreground">
              Nothing is stored. Masking rules and pipelines are not applied to this preview.
            </p>
            <div aria-live="polite">
              {#if result?.log}
                <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-sm" data-testid="mapping-result">
                  <dt class="text-muted-foreground">Message</dt>
                  <dd class="break-all">{result.log.message}</dd>
                  <dt class="text-muted-foreground">Level</dt>
                  <dd>{result.log.level}</dd>
                  <dt class="text-muted-foreground">Service</dt>
                  <dd class="break-all">{result.log.service}</dd>
                  <dt class="text-muted-foreground">Time</dt>
                  <dd>{formatTimestamp(result.log.time)}</dd>
                </dl>
              {:else if result}
                <p class="text-sm text-destructive-text">This event would not become a log: {result.error}</p>
              {/if}
            </div>
          {/if}
        </div>
      {/if}

      {#if receiver && withOptions}
        {#key receiver.id}
          <ReceiverOptions
            adapterType={receiver.adapterType}
            {name}
            fieldMapping={mapping}
            current={{ incidentSettings: receiver.incidentSettings, minLevel: receiver.minLevel }}
            {onTest}
            disabled={submitting}
            bind:choices
          />
        {/key}
      {/if}

      {#if error}
        <Notice tone="danger" compact text={error} />
      {/if}

      <DialogFooter>
        <Button type="button" variant="outline" onclick={onClose} disabled={submitting}>Cancel</Button>
        <Button type="submit" disabled={submitting || !name.trim() || (withOptions && choices?.incomplete)} class="gap-2">
          {#if submitting}<Spinner size="sm" />{/if}
          Save changes
        </Button>
      </DialogFooter>
    </form>
  </DialogContent>
</Dialog>
