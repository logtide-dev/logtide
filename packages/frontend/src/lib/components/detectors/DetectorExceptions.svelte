<!--
  Exceptions of one detector: what it finds that fits one is skipped, with no
  detection, incident or notice. Nothing is drawn when there are none: the card
  around it says so. The page opens the form for a new one.
-->
<script lang="ts">
  import { untrack } from 'svelte';
  import type { ExceptionCondition, SigmaException, SigmaExceptionListItem } from '@logtide/shared';
  import { sigmaAPI } from '$lib/api/sigma';
  import type { Detector } from '$lib/api/detectors';
  import { toastStore } from '$lib/stores/toast';
  import ExceptionConditions from '$lib/components/siem/incidents/ExceptionConditions.svelte';
  import ExceptionExpiry from '$lib/components/siem/shared/ExceptionExpiry.svelte';
  import { DEFAULT_EXPIRY, expiresAtOf, expiryIsValid, type ExpiryChoice } from '$lib/components/siem/shared/exception-expiry';
  import EditExceptionDialog from '$lib/components/siem/rules/EditExceptionDialog.svelte';
  import { exceptionSentence } from '$lib/components/siem/shared/exception-text';
  import RowMenu from '$lib/components/siem/shared/RowMenu.svelte';
  import * as Dialog from '$lib/components/ui/dialog';
  import Notice from '$lib/components/app/Notice.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Label } from '$lib/components/ui/label';
  import { Textarea } from '$lib/components/ui/textarea';

  interface Props {
    organizationId: string;
    detector: Detector;
    canManage: boolean;
    /** The form for a new one. */
    adding?: boolean;
    /** How many there are, null until that is known. */
    count?: number | null;
  }

  let { organizationId, detector, canManage, adding = $bindable(false), count = $bindable(null) }: Props = $props();

  const uid = $props.id();

  let exceptions = $state<SigmaException[]>([]);
  let error = $state('');

  async function load() {
    error = '';
    try {
      exceptions = (await sigmaAPI.listExceptions(detector.id, organizationId)).exceptions;
      count = exceptions.length;
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not load the exceptions';
    }
  }
  untrack(() => void load());

  const expired = (e: SigmaException) => !!e.expiresAt && new Date(e.expiresAt).getTime() <= Date.now();

  // A new one.
  let conditions = $state<ExceptionCondition[]>([]);
  let reason = $state('');
  let expiry = $state<ExpiryChoice>(DEFAULT_EXPIRY);
  let expiryDate = $state('');
  let saving = $state(false);
  let saveError = $state('');

  function start() {
    const field = detector.type === 'log_volume' ? 'service' : 'entity.user';
    conditions = [{ field, operator: 'equals', values: [] }];
    reason = '';
    expiry = DEFAULT_EXPIRY;
    expiryDate = '';
    saveError = '';
  }
  $effect.pre(() => {
    if (adding) untrack(start);
  });

  const valid = $derived(conditions.length > 0 && conditions.every((c) => c.field.trim() && c.values.length > 0));

  async function add() {
    if (!valid || saving) return;
    saving = true;
    saveError = '';
    try {
      await sigmaAPI.createException(detector.id, organizationId, {
        conditions: conditions.map((c) => ({ field: c.field.trim(), operator: c.operator, values: c.values })),
        ...(reason.trim() && { reason: reason.trim() }),
        expiresAt: expiresAtOf(expiry, expiryDate),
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

  const words = (e: SigmaException) => exceptionSentence(e);
</script>

  {#if error}
    <Notice compact tone="danger" title="Could not load the exceptions" text={error}>
      {#snippet actions()}<Button variant="outline" size="sm" class="max-md:h-11" onclick={load}>Retry</Button>{/snippet}
    </Notice>
  {:else if exceptions.length > 0}
    <ul class="divide-y divide-border rounded-md border text-sm" aria-label="Exceptions of this detector">
      {#each exceptions as e (e.id)}
        <li class="flex items-start justify-between gap-3 px-3 py-1.5">
          <span class="min-w-0">
            <span class="block break-words font-medium">{words(e)}{#if e.expiresAt}, {expired(e) ? 'expired' : 'until'} <Timestamp value={e.expiresAt} precision="minute" />{/if}</span>
            <span class="block break-words text-xs text-muted-foreground">
              {e.reason ?? 'No reason given'} · Held back {e.hitCount.toLocaleString('en-US')} {e.hitCount === 1 ? 'time' : 'times'}
            </span>
          </span>
          {#if canManage}
            <RowMenu
              name="exception: {words(e)}"
              actions={[
                { label: 'Edit', onSelect: () => edit(e) },
                {
                  label: 'Delete',
                  destructive: true,
                  onSelect: () => {
                    deleting = e;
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

<EditExceptionDialog bind:open={editOpen} {organizationId} exception={editing} onSaved={load} />
<ConfirmDialog
  bind:open={deleteOpen}
  title="Delete exception"
  description="What it skipped creates detections again."
  confirmLabel="Delete"
  onConfirm={remove}
/>

<Dialog.Root bind:open={adding}>
  <Dialog.Content class="max-w-2xl">
    <Dialog.Header>
      <Dialog.Title>Add exception</Dialog.Title>
      <Dialog.Description>What fits it is skipped from now on: no detection, no incident, no notice.</Dialog.Description>
    </Dialog.Header>
    <form
      class="space-y-3"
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
      <ExceptionExpiry bind:choice={expiry} bind:date={expiryDate} />
      {#if saveError}<p role="alert" class="text-sm text-destructive-text">{saveError}</p>{/if}
      <Dialog.Footer>
        <Button type="button" variant="outline" onclick={() => (adding = false)}>Cancel</Button>
        <Button type="submit" disabled={!valid || !expiryIsValid(expiry, expiryDate) || saving}>Save exception</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
