<script lang="ts">
  import {
    sigmaTuningAPI,
    type BuiltInAlias,
    type FieldAlias,
  } from '$lib/api/sigma-tuning';
  import { toastStore } from '$lib/stores/toast';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '$lib/components/ui/collapsible';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { SelectField } from '$lib/components/ui/select';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import RowMenu from '../shared/RowMenu.svelte';

  interface Props {
    organizationId: string;
    projects: Array<{ id: string; name: string }>;
    canManage: boolean;
  }

  let { organizationId, projects, canManage }: Props = $props();

  const uid = $props.id();

  const SOURCE_LABELS: Record<string, string> = {
    webserver: 'Web server and proxy logs',
    process: 'Process and Windows events',
    auditd: 'Linux audit logs',
    cloudtrail: 'AWS CloudTrail',
  };

  let aliases = $state<FieldAlias[]>([]);
  let builtIn = $state<BuiltInAlias[]>([]);
  let loading = $state(true);
  let error = $state('');

  let open = $state(false);
  let editing = $state<FieldAlias | null>(null);
  let field = $state('');
  let names = $state('');
  let pattern = $state('');
  let projectId = $state('');
  let saving = $state(false);
  let saveError = $state('');

  let deleteOpen = $state(false);
  let toDelete = $state<FieldAlias | null>(null);

  let sequence = 0;

  async function load(org: string) {
    const current = ++sequence;
    loading = true;
    error = '';
    try {
      const res = await sigmaTuningAPI.listAliases(org);
      if (current !== sequence) return;
      aliases = res.aliases;
      builtIn = res.builtIn;
    } catch (e) {
      if (current !== sequence) return;
      error = e instanceof Error ? e.message : 'Failed to load field names';
    } finally {
      if (current === sequence) loading = false;
    }
  }

  $effect(() => {
    aliases = [];
    builtIn = [];
    load(organizationId);
  });

  const sources = $derived([...new Set(builtIn.map((b) => b.source))]);
  const list = $derived(
    names
      .split(/[\s,]+/)
      .map((v) => v.trim())
      .filter(Boolean),
  );

  const scope = (a: FieldAlias) =>
    [
      a.servicePattern ? `services ${a.servicePattern}` : 'mapped services',
      a.projectId ? (projects.find((p) => p.id === a.projectId)?.name ?? 'one project') : 'all projects',
    ].join(', ');

  function startAdd() {
    editing = null;
    field = names = pattern = projectId = saveError = '';
    open = true;
  }

  function startEdit(a: FieldAlias) {
    editing = a;
    field = a.field;
    names = a.aliases.join(', ');
    pattern = a.servicePattern ?? '';
    projectId = a.projectId ?? '';
    saveError = '';
    open = true;
  }

  /** Your own list replaces the built-in one, so it starts from it. */
  function startFromBuiltIn(b: BuiltInAlias) {
    const own = aliases.find((a) => a.field === b.field && !a.projectId && !a.servicePattern);
    if (own) return startEdit(own);
    startAdd();
    field = b.field;
    names = [...new Set(builtIn.filter((x) => x.field === b.field).flatMap((x) => x.aliases))].join(', ');
  }

  async function save() {
    if (!field.trim() || list.length === 0 || saving) return;
    saving = true;
    saveError = '';
    try {
      await sigmaTuningAPI.setAlias({
        organizationId,
        projectId: projectId || null,
        servicePattern: pattern.trim() || null,
        field: field.trim(),
        aliases: list,
      });
      open = false;
      toastStore.success('Field names saved. New names stay quiet for 24 hours.');
      await load(organizationId);
    } catch (e) {
      saveError = e instanceof Error ? e.message : 'Could not save the field names';
    } finally {
      saving = false;
    }
  }

  async function restore(org: string, a: FieldAlias) {
    try {
      await sigmaTuningAPI.setAlias({
        organizationId: org,
        projectId: a.projectId,
        servicePattern: a.servicePattern,
        field: a.field,
        aliases: a.aliases,
        quietHours: a.quietUntil && new Date(a.quietUntil).getTime() > Date.now() ? 24 : 0,
      });
      toastStore.success('Field names put back');
      await load(org);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not put the field names back');
    }
  }

  async function remove() {
    const a = toDelete;
    const org = organizationId;
    if (!a) return;
    try {
      await sigmaTuningAPI.deleteAlias(a.id, org);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not remove the field names');
      throw e;
    }
    toastStore.successWithAction(
      `Your names for ${a.field} removed`,
      { label: 'Undo', onClick: () => restore(org, a) },
      10_000,
    );
    await load(org);
  }
</script>

<div class="space-y-4">
  <p class="max-w-prose text-sm text-muted-foreground">
    Rules ask for fields by a fixed name, and your logs may call them something else. LogTide reads the other names
    you list here, only for services with a confirmed log source. The exact name always wins, and logs are not changed.
  </p>

  {#if error}
    <EmptyState variant="error" title="Could not load field names" description={error}>
      {#snippet actions()}
        <Button variant="outline" size="sm" onclick={() => load(organizationId)}>Retry</Button>
      {/snippet}
    </EmptyState>
  {:else if loading && builtIn.length === 0}
    <div class="space-y-2" aria-busy="true">
      <span role="status" class="sr-only">Loading field names</span>
      {#each [1, 2, 3, 4] as row (row)}<Skeleton height="2.5rem" width="100%" />{/each}
    </div>
  {:else}
    <section aria-labelledby="own-fields" class="space-y-2">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <h4 id="own-fields" class="text-sm font-medium">Your field names</h4>
        {#if canManage}
          <Button variant="outline" size="sm" class="max-md:h-11" onclick={startAdd}>Add field name</Button>
        {/if}
      </div>
      {#if aliases.length === 0}
        <p class="rounded-md border px-3 py-2.5 text-sm text-muted-foreground">None yet. The built-in names below apply.</p>
      {:else}
        <ul class="divide-y divide-border rounded-md border">
          {#each aliases as a (a.id)}
            <li class="flex items-start justify-between gap-3 px-3 py-1.5">
              <div class="min-w-0 flex-1 text-sm">
                <p>
                  <span class="break-all font-mono font-medium">{a.field}</span>
                  is also read from
                  <span class="break-all font-mono">{a.aliases.join(', ') || 'nothing else'}</span>
                </p>
                <p class="text-xs text-muted-foreground">
                  For {scope(a)}.
                  {#if a.quietUntil && new Date(a.quietUntil).getTime() > Date.now()}
                    New names quiet until <Timestamp value={a.quietUntil} precision="minute" />.
                  {/if}
                </p>
              </div>
              {#if canManage}
                <RowMenu
                  name="your names of {a.field}"
                  actions={[
                    { label: 'Edit', onSelect: () => startEdit(a) },
                    {
                      label: 'Remove',
                      destructive: true,
                      onSelect: () => {
                        toDelete = a;
                        deleteOpen = true;
                      },
                    },
                  ]}
                />
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
    </section>

    <section aria-labelledby="built-in-fields" class="space-y-2">
      <h4 id="built-in-fields" class="text-sm font-medium">Built in</h4>
      <div class="divide-y divide-border rounded-md border">
        {#each sources as source (source)}
          <Collapsible>
            <CollapsibleTrigger class="group flex w-full items-center gap-2 px-3 py-2 text-left text-sm hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-md:py-3">
              <ChevronRight class="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-90 motion-reduce:transition-none" aria-hidden="true" />
              {SOURCE_LABELS[source] ?? source}
            </CollapsibleTrigger>
            <CollapsibleContent>
              <ul class="divide-y divide-border border-t">
                {#each builtIn.filter((b) => b.source === source) as b (b.field)}
                  <li class="flex items-center justify-between gap-3 py-1 pl-7 pr-3 text-sm">
                    <p class="min-w-0 flex-1">
                      <span class="break-all font-mono font-medium">{b.field}</span>:
                      <span class="break-all font-mono text-muted-foreground">{b.aliases.join(', ')}</span>
                    </p>
                    {#if canManage}
                      <Button variant="ghost" size="sm" class="h-8 max-md:h-11" aria-label="Change names of {b.field}" onclick={() => startFromBuiltIn(b)}>
                        Change
                      </Button>
                    {/if}
                  </li>
                {/each}
              </ul>
            </CollapsibleContent>
          </Collapsible>
        {/each}
      </div>
    </section>
  {/if}
</div>

<Dialog.Root bind:open>
  <Dialog.Content class="max-w-xl">
    <Dialog.Header>
      <Dialog.Title>{editing ? 'Edit field names' : 'Add field names'}</Dialog.Title>
      <Dialog.Description>
        This is the whole list for the field: a name you leave out is no longer read.
      </Dialog.Description>
    </Dialog.Header>
    <form
      class="space-y-4"
      onsubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <div class="space-y-1">
        <Label for="{uid}-field">Field the rule asks for</Label>
        <Input id="{uid}-field" bind:value={field} disabled={!!editing} maxlength={128} placeholder="c-ip" />
      </div>
      <div class="space-y-1">
        <Label for="{uid}-names">Names in your logs, separated by commas</Label>
        <Input id="{uid}-names" bind:value={names} placeholder="client_ip, remote_addr" />
      </div>
      <div class="space-y-1">
        <Label for="{uid}-services">Services (optional)</Label>
        <Input id="{uid}-services" bind:value={pattern} disabled={!!editing} maxlength={200} placeholder="All mapped services" />
      </div>
      {#if projects.length > 1}
        <div class="space-y-1">
          <Label for="{uid}-project">Project</Label>
          <SelectField
            id="{uid}-project"
            class="h-10 w-full"
            disabled={!!editing}
            bind:value={projectId}
            options={[{ value: '', label: 'All projects' }, ...projects.map((p) => ({ value: p.id, label: p.name }))]}
          />
        </div>
      {/if}
      {#if saveError}
        <p role="alert" class="text-sm text-destructive-text">{saveError}</p>
      {/if}
      <Dialog.Footer>
        <Button variant="outline" onclick={() => (open = false)} disabled={saving}>Cancel</Button>
        <Button type="submit" disabled={!field.trim() || list.length === 0 || saving}>Save</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>

<ConfirmDialog
  bind:open={deleteOpen}
  title="Remove your field names"
  description={toDelete ? `Remove your names for ${toDelete.field}? The built-in names apply again.` : ''}
  confirmLabel="Remove"
  onConfirm={remove}
/>
