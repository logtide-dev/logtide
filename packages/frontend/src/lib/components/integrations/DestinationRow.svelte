<script lang="ts">
  import {
    integrationsAPI,
    type Integration,
    type ProjectDestination,
    type TrackerDestination,
  } from '$lib/api/integrations';
  import { toastStore } from '$lib/stores/toast';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import { SelectField } from '$lib/components/ui/select';
  import { PROVIDERS } from './providers';

  interface Props {
    organizationId: string;
    project: { id: string; name: string };
    integrations: Integration[];
    destination?: ProjectDestination;
    onSaved: () => void;
  }

  let { organizationId, project, integrations, destination, onSaved }: Props = $props();

  let editing = $state(false);
  let integrationId = $state('');
  let search = $state('');
  let options = $state<TrackerDestination[]>([]);
  let destinationId = $state('');
  let labels = $state('');
  let issueTypes = $state<{ id: string; name: string }[]>([]);
  let issueTypeId = $state('');
  let busy = $state(false);
  let error = $state('');

  const selected = $derived(integrations.find((i) => i.id === integrationId));
  const info = $derived(selected ? PROVIDERS[selected.provider] : undefined);
  const needsIssueType = $derived(selected?.provider === 'jira');
  const current = $derived(integrations.find((i) => i.id === destination?.integrationId));

  function startEditing() {
    integrationId = destination?.integrationId ?? (integrations.length === 1 ? integrations[0].id : '');
    labels = destination?.labels.join(', ') ?? '';
    search = '';
    options = [];
    destinationId = '';
    issueTypes = [];
    issueTypeId = '';
    error = '';
    editing = true;
    if (integrationId) void find();
  }

  async function run(work: () => Promise<void>) {
    busy = true;
    error = '';
    try {
      await work();
    } catch (err) {
      error = err instanceof Error ? err.message : 'The request failed';
    } finally {
      busy = false;
    }
  }

  const find = () =>
    run(async () => {
      options = (await integrationsAPI.searchDestinations(organizationId, integrationId, search.trim())).destinations;
      destinationId = options.some((o) => o.id === destination?.destinationId) ? destination!.destinationId : '';
      await loadIssueTypes();
    });

  async function loadIssueTypes() {
    issueTypes = [];
    issueTypeId = '';
    if (!needsIssueType || !destinationId) return;
    issueTypes = (await integrationsAPI.issueTypes(organizationId, integrationId, destinationId)).issueTypes;
    issueTypeId = issueTypes.some((t) => t.id === destination?.issueTypeId) ? destination!.issueTypeId! : '';
  }

  const save = () =>
    run(async () => {
      await integrationsAPI.setDestination(organizationId, project.id, {
        integrationId,
        destinationId,
        ...(needsIssueType ? { issueTypeId } : {}),
        labels: labels.split(',').map((l) => l.trim()).filter(Boolean),
      });
      toastStore.success('Destination saved');
      editing = false;
      onSaved();
    });

  const remove = () =>
    run(async () => {
      await integrationsAPI.removeDestination(organizationId, project.id);
      toastStore.success('Destination removed');
      editing = false;
      onSaved();
    });
</script>

<div class="space-y-3 py-3">
  <div class="flex flex-wrap items-center justify-between gap-2">
    <div class="min-w-0">
      <p class="font-medium">{project.name}</p>
      <p class="text-sm text-muted-foreground">
        {#if destination}
          {current?.name}: {destination.destinationName}{destination.issueTypeName ? `, ${destination.issueTypeName}` : ''}
        {:else}
          No destination
        {/if}
      </p>
    </div>
    <Button
      variant="outline"
      size="sm"
      aria-label="{editing ? 'Cancel editing' : 'Set destination for'} {project.name}"
      onclick={() => (editing ? (editing = false) : startEditing())}
    >
      {editing ? 'Cancel' : destination ? 'Change' : 'Set destination'}
    </Button>
  </div>

  {#if editing}
    <div class="space-y-3 rounded-md border border-input p-3">
      <div class="space-y-2">
        <Label for="destination-integration-{project.id}">Integration</Label>
        <SelectField
          id="destination-integration-{project.id}"
          bind:value={integrationId}
          options={integrations.map((i) => ({ value: i.id, label: i.name }))}
          placeholder="Choose an integration"
          onValueChange={() => {
            options = [];
            destinationId = '';
            void find();
          }}
        />
      </div>

      {#if integrationId}
        <div class="space-y-2">
          <Label for="destination-search-{project.id}">{info?.destination ?? 'Destination'}</Label>
          <div class="flex gap-2">
            <Input id="destination-search-{project.id}" type="search" placeholder="Search by name" bind:value={search} />
            <Button type="button" variant="outline" onclick={find} disabled={busy}>Search</Button>
          </div>
          <SelectField
            id="destination-value-{project.id}"
            bind:value={destinationId}
            options={options.map((o) => ({
              value: o.id,
              label: o.isPublic ? `${o.name} (public)` : o.name,
            }))}
            placeholder={busy ? 'Loading...' : options.length ? 'Choose' : 'Nothing found'}
            onValueChange={() => run(loadIssueTypes)}
          />
        </div>
        {#if needsIssueType && destinationId}
          <div class="space-y-2">
            <Label for="destination-type-{project.id}">Issue type</Label>
            <SelectField
              id="destination-type-{project.id}"
              bind:value={issueTypeId}
              options={issueTypes.map((t) => ({ value: t.id, label: t.name }))}
              placeholder="Choose"
            />
          </div>
        {/if}
        <div class="space-y-2">
          <Label for="destination-labels-{project.id}">Labels (optional, comma separated)</Label>
          <Input id="destination-labels-{project.id}" bind:value={labels} />
        </div>
      {/if}

      {#if error}
        <p class="text-sm text-destructive-text" role="alert">{error}</p>
      {/if}

      <div class="flex justify-end gap-2">
        {#if destination}
          <Button type="button" variant="ghost" onclick={remove} disabled={busy}>Remove</Button>
        {/if}
        <Button type="button" onclick={save} disabled={busy || !destinationId || (needsIssueType && !issueTypeId)}>Save</Button>
      </div>
    </div>
  {/if}
</div>
