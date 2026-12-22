<script lang="ts">
  import { untrack } from 'svelte';
  import { exceptionListAPI, type ExceptionListItem, type ExceptionPatch } from '$lib/api/sigma-tuning';
  import { toastStore } from '$lib/stores/toast';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { SelectField } from '$lib/components/ui/select';
  import { Textarea } from '$lib/components/ui/textarea';
  import X from '@lucide/svelte/icons/x';

  interface Props {
    open: boolean;
    organizationId: string;
    exception: ExceptionListItem | null;
    onSaved: () => void;
  }

  let { open = $bindable(false), organizationId, exception, onSaved }: Props = $props();

  const uid = $props.id();
  const MAX_CONDITIONS = 5;
  const OPERATORS = [
    { value: 'equals', label: 'equals' },
    { value: 'contains', label: 'contains' },
    { value: 'in', label: 'is one of' },
    { value: 'cidr', label: 'is in range' },
  ];
  const many = (operator: string) => operator === 'in' || operator === 'cidr';

  // One value per line: a user name may hold a comma.
  type Row = { field: string; operator: string; text: string };

  let rows = $state<Row[]>([]);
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
      rows = from.conditions.map((c) => ({ field: c.field, operator: c.operator, text: c.values.join('\n') }));
      reason = from.reason ?? '';
      expires = from.expiresAt ? local(from.expiresAt) : '';
      error = '';
    });
  });

  const conditions = $derived(
    rows.map((r) => ({
      field: r.field.trim(),
      operator: r.operator,
      values: (many(r.operator) ? r.text.split('\n') : [r.text]).map((v) => v.trim()).filter(Boolean),
    })),
  );
  const valid = $derived(conditions.length > 0 && conditions.every((c) => c.field && c.values.length > 0));

  /** Only what changed is sent, so an expiry already past is left alone. */
  function patch(from: ExceptionListItem): ExceptionPatch {
    const next: ExceptionPatch = {};
    const before = from.conditions.map((c) => ({ field: c.field, operator: c.operator, values: c.values }));
    if (JSON.stringify(before) !== JSON.stringify(conditions)) next.conditions = conditions;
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
      {#each rows as row, i (i)}
        <fieldset class="flex flex-wrap items-start gap-2">
          <legend class="sr-only">Condition {i + 1}</legend>
          <Input class="min-w-[9rem] flex-1" aria-label="Field {i + 1}" bind:value={row.field} />
          <SelectField aria-label="Operator {i + 1}" class="h-10 w-36" bind:value={row.operator} options={OPERATORS} />
          {#if many(row.operator)}
            <Textarea class="min-w-[10rem] flex-[2]" rows={3} aria-label="Values {i + 1}, one per line" placeholder="One value per line" bind:value={row.text} />
          {:else}
            <Input class="min-w-[10rem] flex-[2]" aria-label="Value {i + 1}" bind:value={row.text} />
          {/if}
          <Button variant="ghost" size="icon" aria-label="Remove condition {i + 1}" disabled={rows.length <= 1} onclick={() => (rows = rows.filter((_, at) => at !== i))}>
            <X aria-hidden="true" />
          </Button>
        </fieldset>
      {/each}
      {#if rows.length < MAX_CONDITIONS}
        <Button variant="outline" size="sm" onclick={() => (rows = [...rows, { field: '', operator: 'equals', text: '' }])}>
          Add condition
        </Button>
      {/if}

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
