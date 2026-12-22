<!--
  Exceptions of one detector: what it finds that fits one is skipped, with no
  detection, incident or notice.
-->
<script lang="ts">
  import { untrack } from 'svelte';
  import type { ExceptionCondition, SigmaException, SigmaExceptionListItem } from '@logtide/shared';
  import { sigmaAPI } from '$lib/api/sigma';
  import type { Detector } from '$lib/api/detectors';
  import { toastStore } from '$lib/stores/toast';
  import ExceptionConditions from '$lib/components/siem/incidents/ExceptionConditions.svelte';
  import EditExceptionDialog from '$lib/components/siem/rules/EditExceptionDialog.svelte';
  import { describeCondition } from '$lib/components/siem/shared/exception-text';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Label } from '$lib/components/ui/label';
  import { Textarea } from '$lib/components/ui/textarea';
  import { SelectField } from '$lib/components/ui/select';

  let { organizationId, detector, canManage }: { organizationId: string; detector: Detector; canManage: boolean } =
    $props();

  const uid = $props.id();

  let exceptions = $state<SigmaException[]>([]);
  let loading = $state(true);
  let error = $state('');

  async function load() {
    error = '';
    try {
      exceptions = (await sigmaAPI.listExceptions(detector.id, organizationId)).exceptions;
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not load the exceptions';
    } finally {
      loading = false;
    }
  }
  untrack(() => void load());

  const expired = (e: SigmaException) => !!e.expiresAt && new Date(e.expiresAt).getTime() <= Date.now();

  // A new one.
  let adding = $state(false);
  let conditions = $state<ExceptionCondition[]>([]);
  let reason = $state('');
  let days = $state('0');
  let saving = $state(false);
  let saveError = $state('');

  function start() {
    const field = detector.type === 'log_volume' ? 'service' : 'entity.user';
    conditions = [{ field, operator: 'equals', values: [] }];
    reason = '';
    days = '0';
    saveError = '';
    adding = true;
  }

  const valid = $derived(conditions.length > 0 && conditions.every((c) => c.field.trim() && c.values.length > 0));

  async function add() {
    if (!valid || saving) return;
    saving = true;
    saveError = '';
    try {
      await sigmaAPI.createException(detector.id, organizationId, {
        conditions: conditions.map((c) => ({ field: c.field.trim(), operator: c.operator, values: c.values })),
        ...(reason.trim() && { reason: reason.trim() }),
        ...(days !== '0' && { expiresAt: new Date(Date.now() + Number(days) * 86_400_000).toISOString() }),
      });
      adding = false;
      toastStore.success('Exception added. It applies from now on.');
      await load();
    } catch (e) {
      saveError = e instanceof Error ? e.message : 'Could not add the exception';
    } finally {
      saving = false;
    }
  }

  let editing = $state<SigmaExceptionListItem | null>(null);
  let editOpen = $state(false);
  let deleting = $state<SigmaException | null>(null);
  let deleteOpen = $state(false);

  function edit(e: SigmaException) {
    editing = { ...e, ruleTitle: detector.name, projectId: detector.projectId, createdByName: null };
    editOpen = true;
  }

  async function remove() {
    if (!deleting) return;
    try {
      await sigmaAPI.deleteException(detector.id, deleting.id, organizationId);
      toastStore.success('Exception deleted');
      await load();
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not delete the exception');
      throw e;
    }
  }

  const words = (e: SigmaException) => e.conditions.map(describeCondition).join(' and ');
</script>

<section class="space-y-3" aria-label="Exceptions">
  <h2 class="text-lg font-semibold">Exceptions</h2>
  <p class="text-sm text-muted-foreground">
    What this detector finds that fits an exception is skipped: no detection, no incident, no notice.
  </p>
  {#if loading}
    <p role="status" class="text-sm text-muted-foreground">Loading...</p>
  {:else if error}
    <p role="alert" class="text-sm text-destructive-text">{error} <Button variant="link" onclick={load}>Retry</Button></p>
  {:else if exceptions.length === 0}
    <p role="status" class="text-sm">No exception.</p>
  {:else}
    <ul class="divide-y divide-border rounded-md border border-border text-sm">
      {#each exceptions as e (e.id)}
        <li class="flex flex-wrap items-center justify-between gap-3 px-3 py-2">
          <span class="min-w-0">
            <span class="break-all font-mono text-xs">{words(e)}</span>
            {#if e.reason}<span class="block break-words">{e.reason}</span>{/if}
            <span class="block text-muted-foreground">
              {#if !e.expiresAt}
                Never expires.
              {:else}
                {expired(e) ? 'Expired on' : 'Expires on'} <Timestamp value={e.expiresAt} precision="minute" />.
              {/if}
              Skipped {e.hitCount.toLocaleString('en-US')} times.
            </span>
          </span>
          {#if canManage}
            <span class="flex gap-2">
              <Button variant="outline" size="sm" aria-label="Edit exception: {words(e)}" onclick={() => edit(e)}>Edit</Button>
              <Button
                variant="ghost"
                size="sm"
                aria-label="Delete exception: {words(e)}"
                onclick={() => {
                  deleting = e;
                  deleteOpen = true;
                }}
              >
                Delete
              </Button>
            </span>
          {/if}
        </li>
      {/each}
    </ul>
  {/if}

  {#if canManage && !adding}
    <Button variant="outline" onclick={start}>Add exception</Button>
  {:else if canManage}
    <form
      class="space-y-3 rounded-md border border-border p-3"
      aria-label="New exception"
      onsubmit={(event) => {
        event.preventDefault();
        add();
      }}
    >
      <p class="text-sm text-muted-foreground">
        {#if detector.type === 'log_volume'}
          Use <code>service</code> to silence one service.
        {:else}
          Use <code>entity.user</code> or <code>entity.ip</code> (either of the two addresses), <code>service</code>, or a
          field of the sign-in log. Places cannot be used here: confirm a known place instead.
        {/if}
        All conditions must hold. Values are added with Enter or Add.
      </p>
      <ExceptionConditions {conditions} rule={detector.name} onChange={(next) => (conditions = next)} />
      <div class="space-y-1">
        <Label for="{uid}-reason">Reason</Label>
        <Textarea id="{uid}-reason" rows={2} maxlength={500} bind:value={reason} />
      </div>
      <div class="space-y-1">
        <Label for="{uid}-expires">Expires</Label>
        <SelectField
          id="{uid}-expires"
          class="w-48"
          bind:value={days}
          options={[
            { value: '0', label: 'Never' },
            { value: '7', label: 'In 7 days' },
            { value: '30', label: 'In 30 days' },
            { value: '90', label: 'In 90 days' },
          ]}
        />
      </div>
      {#if saveError}<p role="alert" class="text-sm text-destructive-text">{saveError}</p>{/if}
      <div class="flex gap-2">
        <Button type="submit" disabled={!valid || saving}>Save exception</Button>
        <Button type="button" variant="ghost" onclick={() => (adding = false)}>Cancel</Button>
      </div>
    </form>
  {/if}
</section>

<EditExceptionDialog bind:open={editOpen} {organizationId} exception={editing} onSaved={load} />
<ConfirmDialog
  bind:open={deleteOpen}
  title="Delete exception"
  description="What it skipped creates detections again."
  confirmLabel="Delete"
  onConfirm={remove}
/>
