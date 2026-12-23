<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { untrack, type Snippet } from 'svelte';
  import { browser } from '$app/environment';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { toastStore } from '$lib/stores/toast';
  import { riskAPI, type EntityGroup, type EntityType, type RiskSettings } from '$lib/api/risk';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import RowMenu from '$lib/components/siem/shared/RowMenu.svelte';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn } from '$lib/components/app/data-table';
  import PageSkeleton from '$lib/components/app/PageSkeleton.svelte';
  import * as Dialog from '$lib/components/ui/dialog';
  import Plus from '@lucide/svelte/icons/plus';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Textarea } from '$lib/components/ui/textarea';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Label } from '$lib/components/ui/label';
  import { SelectField } from '$lib/components/ui/select';
  import TypeIcon from '$lib/components/entities/TypeIcon.svelte';
  import { TYPE_LABELS, n } from '$lib/components/entities/entity-text';
  import { toList } from '$lib/components/detectors/detector-form';

  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');
  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  let settings = $state<RiskSettings | null>(null);
  let groups = $state<EntityGroup[]>([]);
  let error = $state('');

  const canEdit = $derived(!!settings?.canChangeEntities);

  async function load() {
    const org = $currentOrganization;
    if (!org) return;
    error = '';
    try {
      [settings, groups] = await Promise.all([riskAPI.settings(org.id), riskAPI.groups(org.id)]);
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not load the score settings';
    }
  }

  $effect(() => {
    if (!browser || !$currentOrganization) return;
    $currentOrganization.id;
    untrack(load);
  });

  let dialog = $state<{ title: string; description: string; label: string; destructive: boolean; run: () => Promise<unknown> } | null>(null);
  let dialogOpen = $state(false);

  function ask(title: string, description: string, label: string, run: () => Promise<unknown>, destructive = false) {
    dialog = { title, description, label, run, destructive };
    dialogOpen = true;
  }

  async function perform() {
    try {
      await dialog?.run();
      await load();
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not save');
      throw e;
    }
  }

  const save = (change: Parameters<typeof riskAPI.saveSettings>[1]) =>
    riskAPI.saveSettings($currentOrganization!.id, change);

  const switchEntities = (on: boolean) =>
    on
      ? ask(
          'Score addresses and hosts',
          'LogTide will add up the detections of each public address and host, counting from now. When a score reaches its line it opens an incident, or adds to the one already open.',
          'Turn on',
          () => save({ entitiesEnabled: true }),
        )
      : ask(
          'Stop scoring addresses and hosts',
          'No new score incidents for addresses and hosts. Existing incidents and detections stay. Turning it on again starts counting from that moment.',
          'Turn off',
          () => save({ entitiesEnabled: false }),
        );

  const switchUsers = (on: boolean) =>
    on
      ? ask(
          'Score users',
          'This adds up detections for named accounts, often of employees: it is an assessment of people. Owners and admins will see it. In some countries, including in the European Union, you may have to inform them or agree it with their representatives first. It counts from now.',
          'Turn on for users',
          () => save({ usersEnabled: true }),
        )
      : ask(
          'Stop scoring users',
          'The scores of users are removed, with their resets. Incidents and detections stay.',
          'Turn off for users',
          () => save({ usersEnabled: false }),
          true,
        );

  // One form for a new group and for a change.
  let editing = $state<string | null>(null);
  let formOpen = $state(false);
  let name = $state('');
  let entityType = $state<string>('ip');
  let members = $state('');
  let excluded = $state(false);
  let threshold = $state<string>('50');
  let formError = $state('');

  function edit(group?: EntityGroup) {
    editing = group?.id ?? null;
    name = group?.name ?? '';
    entityType = group?.entityType ?? 'ip';
    members = group?.members.join('\n') ?? '';
    excluded = group?.excluded ?? false;
    threshold = String(group?.threshold ?? 50);
    formError = '';
    formOpen = true;
  }

  const formReady = $derived(
    !!name.trim() && toList(members).length > 0 && (excluded || Number(threshold) >= 1),
  );

  async function submit() {
    const org = $currentOrganization;
    if (!org || !formReady) return;
    const group = {
      name: name.trim(),
      entityType: entityType as EntityType,
      members: toList(members),
      threshold: excluded ? null : Number(threshold),
      excluded,
    };
    formError = '';
    try {
      if (editing) await riskAPI.updateGroup(org.id, editing, group);
      else await riskAPI.createGroup(org.id, group);
      formOpen = false;
      toastStore.success('Group saved');
      await load();
    } catch (e) {
      formError = e instanceof Error ? e.message : 'Could not save the group';
    }
  }

  const deleteGroup = (g: EntityGroup) =>
    ask(
      `Delete ${g.name}`,
      g.excluded ? 'Its members are scored again.' : 'Its members go back to the line of 100.',
      'Delete',
      () => riskAPI.deleteGroup($currentOrganization!.id, g.id),
      true,
    );

  const entries = (g: EntityGroup) => `${n(g.members.length)} ${g.members.length === 1 ? 'entry' : 'entries'}`;
  const changes = (g: EntityGroup) => (g.excluded ? 'Left out of the score' : `Incident at ${n(g.threshold ?? 100)}`);

  // svelte-check sees two copies of the Snippet type.
  const asSnippet = (s: unknown) => s as Snippet;
  const snip = (s: unknown) => s as Snippet<[EntityGroup]>;
  const columns = $derived<DataTableColumn<EntityGroup>[]>([
    { key: 'name', header: 'Name', class: 'w-full max-w-0 min-w-52', cell: snip(nameCell) },
    { key: 'effect', header: 'What it changes', class: 'whitespace-nowrap', cell: snip(effectCell) },
    ...(canEdit ? [{ key: 'actions', header: '', class: 'w-10', cell: snip(actionsCell) }] : []),
  ]);
</script>

<svelte:head>
  <title>Score settings - LogTide</title>
</svelte:head>

{#snippet nameCell(g: EntityGroup)}
  <div class="flex items-center gap-2.5">
    <TypeIcon type={g.entityType} />
    <div class="min-w-0 flex-1">
      <p class="truncate font-medium" title={g.name}>{g.name}</p>
      <p class="truncate text-xs text-muted-foreground" title={g.members.join(', ')}>{TYPE_LABELS[g.entityType]} · {entries(g)}: {g.members.join(', ')}</p>
    </div>
  </div>
{/snippet}
{#snippet effectCell(g: EntityGroup)}{changes(g)}{/snippet}
{#snippet actionsCell(g: EntityGroup)}
  <RowMenu
    name="group {g.name}"
    actions={[
      { label: 'Edit', onSelect: () => edit(g) },
      { label: 'Delete', destructive: true, onSelect: () => deleteGroup(g) },
    ]}
  />
{/snippet}
{#snippet mobileRow(g: EntityGroup)}
  <div class="flex items-start gap-2 text-sm">
    <div class="min-w-0 flex-1 space-y-1">
      {@render nameCell(g)}
      <p>{changes(g)}</p>
    </div>
    {#if canEdit}{@render actionsCell(g)}{/if}
  </div>
{/snippet}

{#snippet onOff(on: boolean)}
  <span class="inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium">
    <span class="size-2 rounded-full {on ? 'bg-success' : 'bg-muted-foreground'}" aria-hidden="true"></span>{on ? 'On' : 'Off'}
  </span>
{/snippet}
{#snippet scoredTitle()}<h2 class="font-medium">What gets a score</h2>{/snippet}
{#snippet groupsTitle()}<h2 class="font-medium">Groups</h2>{/snippet}

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <SecurityHeader
    section="entities"
    title="Score settings"
    description="What LogTide adds up, and when a score opens an incident."
    breadcrumbs={[{ label: 'Entities', href: '/dashboard/security/entities' }, { label: 'Score settings' }]}
    primary={canEdit ? asSnippet(newGroup) : undefined}
  />

  {#if error}
    <EmptyState variant="error" title="Could not load the score settings" description={error}>
      {#snippet actions()}
        <Button variant="outline" onclick={load}>Retry</Button>
      {/snippet}
    </EmptyState>
  {:else if !settings}
    <PageSkeleton label="Loading..." rows={2} rowClass="h-56" />
  {:else}
    <div class="space-y-4">
      <ListPanel label="What gets a score" heading={asSnippet(scoredTitle)}>
        <ul class="divide-y divide-border rounded-md border text-sm">
          <li class="flex flex-wrap items-center justify-between gap-3 p-3">
            <div class="min-w-0 max-w-prose flex-1 basis-64 space-y-1">
              <h3 class="flex items-center gap-2 font-medium">Addresses and hosts {@render onOff(settings.entitiesEnabled)}</h3>
              <p class="text-muted-foreground">
                Many weak signals about one address or host can be worth an incident. The score shows every detection it is made of.
              </p>
            </div>
            {#if settings.canChangeEntities}
              <Button variant="outline" size="sm" class="max-md:h-11 max-md:w-full" onclick={() => switchEntities(!settings!.entitiesEnabled)}>
                {settings.entitiesEnabled ? 'Turn off' : 'Turn on'}
              </Button>
            {:else}
              <p class="text-muted-foreground">Only owners and admins can change this.</p>
            {/if}
          </li>
          <li class="flex flex-wrap items-center justify-between gap-3 p-3">
            <div class="min-w-0 max-w-prose flex-1 basis-64 space-y-1">
              <h3 class="flex items-center gap-2 font-medium">Users {@render onOff(settings.usersEnabled)}</h3>
              <p class="text-muted-foreground">
                A separate switch, because a score of a user is an assessment of a person. It is a sum of signals about an account,
                and it cannot tell who did something or why.
              </p>
            </div>
            {#if settings.canChangeUsers}
              <Button variant="outline" size="sm" class="max-md:h-11 max-md:w-full" onclick={() => switchUsers(!settings!.usersEnabled)}>
                {settings.usersEnabled ? 'Turn off for users' : 'Turn on for users'}
              </Button>
            {:else}
              <p class="text-muted-foreground">Only an owner of the organization can change this.</p>
            {/if}
          </li>
        </ul>
      </ListPanel>

      <ListPanel label="Groups" heading={asSnippet(groupsTitle)} note="A score opens an incident at 100, unless a group says otherwise">
        {#if groups.length === 0}
          <EmptyState
            variant="no-data"
            title="No group yet"
            description="Give some entities a lower line, for example administrators at 50, or leave your own scanner out of the score."
          >
            {#snippet actions()}
              {#if canEdit}<Button variant="outline" size="sm" onclick={() => edit()}>Create a group</Button>{/if}
            {/snippet}
          </EmptyState>
        {:else}
          <DataTable {columns} rows={groups} rowKey={(g: EntityGroup) => g.id} mobileRow={snip(mobileRow)} />
        {/if}
      </ListPanel>
    </div>
  {/if}
</div>

{#snippet newGroup()}
  <Button {@attach shortcutKey(PAGE_KEYS.create, 'New group')} size="sm" class="max-md:h-11 max-md:flex-1" onclick={() => edit()}>
    <Plus aria-hidden="true" />
    New group
  </Button>
{/snippet}

<Dialog.Root bind:open={formOpen}>
  <Dialog.Content class="max-w-lg">
    <Dialog.Header>
      <Dialog.Title>{editing ? 'Edit group' : 'New group'}</Dialog.Title>
      <Dialog.Description>Entities that share a line of their own, or that are not scored.</Dialog.Description>
    </Dialog.Header>
    <form
      class="space-y-4"
      aria-label={editing ? 'Edit group' : 'New group'}
      onsubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <label class="block space-y-1 text-sm">
        <span>Name</span>
        <Input bind:value={name} maxlength={100} />
      </label>
      <div class="space-y-1">
        <Label for="group-type">Made of</Label>
        <SelectField
          id="group-type"
          class="w-full max-md:h-11"
          bind:value={entityType}
          options={[
            { value: 'ip', label: 'IP addresses' },
            { value: 'host', label: 'Hosts' },
            ...(settings?.canSeeUsers ? [{ value: 'user', label: 'Users' }] : []),
          ]}
        />
      </div>
      <label class="block space-y-1 text-sm">
        <span>Members, one per line. * stands for anything{entityType === 'ip' ? ', and ranges such as 10.0.0.0/8 work' : ''}.</span>
        <Textarea bind:value={members} />
      </label>
      <span class="flex items-center gap-2 max-md:min-h-11">
        <Checkbox id="group-excluded" bind:checked={excluded} />
        <Label for="group-excluded">Leave them out of the score</Label>
      </span>
      {#if !excluded}
        <label class="block space-y-1 text-sm">
          <span>Open an incident at</span>
          <Input type="number" min="1" max="10000" bind:value={threshold} />
        </label>
      {/if}
      {#if formError}<p role="alert" class="text-sm text-destructive-text">{formError}</p>{/if}
      <Dialog.Footer>
        <Button type="button" variant="outline" onclick={() => (formOpen = false)}>Cancel</Button>
        <Button type="submit" disabled={!formReady}>Save group</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>

<ConfirmDialog
  bind:open={dialogOpen}
  title={dialog?.title ?? ''}
  description={dialog?.description}
  confirmLabel={dialog?.label ?? 'Confirm'}
  destructive={dialog?.destructive ?? false}
  onConfirm={perform}
/>
