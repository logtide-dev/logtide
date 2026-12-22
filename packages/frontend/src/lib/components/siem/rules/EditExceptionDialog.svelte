<script lang="ts">
  import { untrack } from 'svelte';
  import type { ExceptionCondition, SigmaExceptionListItem, UpdateExceptionInput } from '@logtide/shared';
  import { exceptionListAPI } from '$lib/api/sigma-tuning';
  import { toastStore } from '$lib/stores/toast';
  import ExceptionConditions from '$lib/components/siem/incidents/ExceptionConditions.svelte';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Textarea } from '$lib/components/ui/textarea';

  interface Props {
    open: boolean;
    organizationId: string;
    exception: SigmaExceptionListItem | null;
    onSaved: () => void;
  }

  let { open = $bindable(false), organizationId, exception, onSaved }: Props = $props();

  const uid = $props.id();

  let conditions = $state<ExceptionCondition[]>([]);
  let reason = $state('');
  let expires = $state('');
  let saving = $state(false);
  let error = $state('');

  const pad = (n: number) => String(n).padStart(2, '0');
  /** datetime-local wants local wall time without a zone. */
  function local(value: string | Date): string {
    const d = new Date(value);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  $effect(() => {
    if (!open || !exception) return;
    const from = exception;
    untrack(() => {
      conditions = from.conditions.map((c) => ({ ...c, values: [...c.values] }));
      reason = from.reason ?? '';
      expires = from.expiresAt ? local(from.expiresAt) : '';
      error = '';
    });
  });

  const valid = $derived(
    conditions.length > 0 && conditions.every((c) => c.field.trim() && c.values.length > 0),
  );

  /** Only what changed is sent, so an expiry already past is left alone. */
  function patch(from: SigmaExceptionListItem): UpdateExceptionInput {
    const next: UpdateExceptionInput = {};
    const shape = (list: ExceptionCondition[]) =>
      list.map((c) => ({ field: c.field.trim(), operator: c.operator, values: c.values }));
    if (JSON.stringify(shape(from.conditions)) !== JSON.stringify(shape(conditions))) {
      next.conditions = shape(conditions);
    }
    if ((from.reason ?? '') !== reason.trim()) next.reason = reason.trim() || null;
    if ((from.expiresAt ? local(from.expiresAt) : '') !== expires) {
      next.expiresAt = expires ? new Date(expires).toISOString() : null;
    }
    return next;
  }

  function preset(days: number | null) {
    expires = days === null ? '' : local(new Date(Date.now() + days * 86_400_000));
  }

  async function save() {
    if (!exception || !valid || saving) return;
    const changes = patch(exception);
    if (Object.keys(changes).length === 0) {
      open = false;
      return;
    }
    saving = true;
    error = '';
    try {
      await exceptionListAPI.update(exception.id, organizationId, changes);
      open = false;
      toastStore.success('Exception saved');
      onSaved();
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not save the exception';
    } finally {
      saving = false;
    }
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="max-w-2xl">
    <Dialog.Header>
      <Dialog.Title>Edit exception</Dialog.Title>
      <Dialog.Description>
        Matches of "{exception?.ruleTitle}" that fit all conditions are skipped.
      </Dialog.Description>
    </Dialog.Header>

    <div data-dialog-scroll-body class="max-h-[60vh] space-y-4 overflow-y-auto py-2">
      <ExceptionConditions
        {conditions}
        rule={exception?.ruleTitle ?? ''}
        onChange={(next) => (conditions = next)}
      />

      <div class="space-y-1">
        <Label for="{uid}-reason">Reason</Label>
        <Textarea id="{uid}-reason" rows={2} maxlength={500} bind:value={reason} />
      </div>

      <div class="space-y-2">
        <Label for="{uid}-expires">Expires</Label>
        <div class="flex flex-wrap items-center gap-2">
          <Input id="{uid}-expires" type="datetime-local" class="w-auto" bind:value={expires} />
          <Button variant="outline" size="sm" onclick={() => preset(null)}>Never</Button>
          <Button variant="outline" size="sm" onclick={() => preset(7)}>In 7 days</Button>
          <Button variant="outline" size="sm" onclick={() => preset(30)}>In 30 days</Button>
        </div>
      </div>

      {#if error}
        <p role="alert" class="text-sm text-destructive-text">{error}</p>
      {/if}
    </div>

    <Dialog.Footer>
      <Button variant="outline" onclick={() => (open = false)} disabled={saving}>Cancel</Button>
      <Button onclick={save} disabled={!valid || saving}>Save</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
