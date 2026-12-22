<script lang="ts">
  import { untrack } from 'svelte';
  import { browser } from '$app/environment';
  import { currentOrganization } from '$lib/stores/organization';
  import { layoutStore } from '$lib/stores/layout';
  import { toastStore } from '$lib/stores/toast';
  import { riskAPI, type EntityGroup, type EntityType, type RiskSettings } from '$lib/api/risk';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Textarea } from '$lib/components/ui/textarea';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Label } from '$lib/components/ui/label';
  import { SelectField } from '$lib/components/ui/select';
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
</script>

<svelte:head>
  <title>Score settings - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <SecurityHeader
    section="entities"
    title="Score settings"
    breadcrumbs={[{ label: 'Entities', href: '/dashboard/security/entities' }, { label: 'Score settings' }]}
  />

  {#if error}
    <EmptyState variant="error" title="Could not load the score settings" description={error}>
      {#snippet actions()}
        <Button variant="outline" onclick={load}>Retry</Button>
      {/snippet}
    </EmptyState>
  {:else if !settings}
    <p role="status" class="text-sm text-muted-foreground">Loading...</p>
  {:else}
    <div class="space-y-8">
      <section class="space-y-3 rounded-lg border border-border bg-card p-4" aria-label="Addresses and hosts">
        <h2 class="text-lg font-semibold">Addresses and hosts: {settings.entitiesEnabled ? 'on' : 'off'}</h2>
        <p class="text-sm">
          Many weak signals about one address or host can be worth an incident. The score shows every detection it is made of.
        </p>
        {#if settings.canChangeEntities}
          <Button variant="outline" onclick={() => switchEntities(!settings!.entitiesEnabled)}>
            {settings.entitiesEnabled ? 'Turn off' : 'Turn on'}
          </Button>
        {:else}
          <p class="text-sm text-muted-foreground">Only owners and admins can change this.</p>
        {/if}
      </section>

      <section class="space-y-3 rounded-lg border border-border bg-card p-4" aria-label="Users">
        <h2 class="text-lg font-semibold">Users: {settings.usersEnabled ? 'on' : 'off'}</h2>
        <p class="text-sm">
          A separate switch, because a score of a user is an assessment of a person. It is a sum of signals about an account,
          and it cannot tell who did something or why.
        </p>
        {#if settings.canChangeUsers}
          <Button variant="outline" onclick={() => switchUsers(!settings!.usersEnabled)}>
            {settings.usersEnabled ? 'Turn off for users' : 'Turn on for users'}
          </Button>
        {:else}
          <p class="text-sm text-muted-foreground">Only an owner of the organization can change this.</p>
        {/if}
      </section>

      <section class="space-y-3" aria-label="Groups">
        <h2 class="text-lg font-semibold">Groups</h2>
        <p class="text-sm text-muted-foreground">
          A score opens an incident at 100. Give a group a lower line, for example administrators at 50, or leave it out.
        </p>
        {#if groups.length === 0}
          <p role="status" class="text-sm">No group yet.</p>
        {:else}
          <ul class="divide-y divide-border rounded-md border border-border text-sm">
            {#each groups as g (g.id)}
              <li class="flex flex-wrap items-center justify-between gap-3 px-3 py-2">
                <span class="min-w-0">
                  <span class="break-all font-medium">{g.name}</span>
                  <span class="block text-muted-foreground">
                    {TYPE_LABELS[g.entityType]}, {n(g.members.length)} {g.members.length === 1 ? 'entry' : 'entries'},
                    {g.excluded ? 'left out of the score' : `incident at ${n(g.threshold ?? 100)}`}
                  </span>
                </span>
                {#if canEdit}
                  <span class="flex gap-2">
                    <Button variant="outline" size="sm" aria-label="Edit group {g.name}" onclick={() => edit(g)}>Edit</Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label="Delete group {g.name}"
                      onclick={() => ask(`Delete ${g.name}`, g.excluded ? 'Its members are scored again.' : 'Its members go back to the line of 100.', 'Delete', () => riskAPI.deleteGroup($currentOrganization!.id, g.id), true)}
                    >
                      Delete
                    </Button>
                  </span>
                {/if}
              </li>
            {/each}
          </ul>
        {/if}
        {#if canEdit && !formOpen}
          <Button variant="outline" onclick={() => edit()}>New group</Button>
        {/if}
        {#if canEdit && formOpen}
          <form
            class="space-y-3 rounded-md border border-border p-3"
            aria-label={editing ? 'Edit group' : 'New group'}
            onsubmit={(e) => {
              e.preventDefault();
              submit();
            }}
          >
            <label class="block space-y-1 text-sm md:w-80">
              <span>Name</span>
              <Input bind:value={name} maxlength={100} />
            </label>
            <div class="space-y-1">
              <Label for="group-type">Made of</Label>
              <SelectField
                id="group-type"
                class="w-full md:w-60"
                bind:value={entityType}
                options={[
                  { value: 'ip', label: 'IP addresses' },
                  { value: 'host', label: 'Hosts' },
                  ...(settings.canSeeUsers ? [{ value: 'user', label: 'Users' }] : []),
                ]}
              />
            </div>
            <label class="block space-y-1 text-sm">
              <span>Members, one per line. * stands for anything{entityType === 'ip' ? ', and ranges such as 10.0.0.0/8 work' : ''}.</span>
              <Textarea bind:value={members} />
            </label>
            <span class="flex items-center gap-2">
              <Checkbox id="group-excluded" bind:checked={excluded} />
              <Label for="group-excluded">Leave them out of the score</Label>
            </span>
            {#if !excluded}
              <label class="block space-y-1 text-sm md:w-60">
                <span>Open an incident at</span>
                <Input type="number" min="1" max="10000" bind:value={threshold} />
              </label>
            {/if}
            {#if formError}<p role="alert" class="text-sm text-destructive-text">{formError}</p>{/if}
            <div class="flex gap-2">
              <Button type="submit" disabled={!formReady}>Save group</Button>
              <Button type="button" variant="ghost" onclick={() => (formOpen = false)}>Cancel</Button>
            </div>
          </form>
        {/if}
      </section>
    </div>
  {/if}
</div>

<ConfirmDialog
  bind:open={dialogOpen}
  title={dialog?.title ?? ''}
  description={dialog?.description}
  confirmLabel={dialog?.label ?? 'Confirm'}
  destructive={dialog?.destructive ?? false}
  onConfirm={perform}
/>
