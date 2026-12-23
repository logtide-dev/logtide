<script lang="ts">
  import { SelectField } from '$lib/components/ui/select';
  import type { ExceptionCondition, ExceptionOperator, SigmaException } from '@logtide/shared';
  import { sigmaAPI } from '$lib/api/sigma';
  import ExceptionExpiry from './ExceptionExpiry.svelte';
  import { DEFAULT_EXPIRY, expiresAtOf, expiryIsValid, type ExpiryChoice } from './exception-expiry';
  import { toastStore } from '$lib/stores/toast';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Textarea } from '$lib/components/ui/textarea';
  import Spinner from '$lib/components/Spinner.svelte';
  import Plus from '@lucide/svelte/icons/plus';
  import X from '@lucide/svelte/icons/x';

  interface Props {
    open: boolean;
    organizationId: string;
    ruleId: string;
    ruleTitle?: string;
    prefill?: { conditions: ExceptionCondition[]; reason?: string };
    onCreated?: (e: SigmaException) => void;
  }

  type Row = { field: string; operator: ExceptionOperator; value: string };

  let {
    open = $bindable(false),
    organizationId,
    ruleId,
    ruleTitle,
    prefill,
    onCreated,
  }: Props = $props();

  const MAX_CONDITIONS = 5;
  const FIELD_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;
  const COMMON_FIELDS = ['service', 'level', 'message', 'hostname', 'trace_id'];
  const uid = $props.id();

  let rows = $state<Row[]>([{ field: '', operator: 'equals', value: '' }]);
  let reason = $state('');
  let expiry = $state<ExpiryChoice>(DEFAULT_EXPIRY);
  let expiryDate = $state('');
  let submitting = $state(false);
  let errorText = $state('');

  function toRow(c: ExceptionCondition): Row {
    return { field: c.field, operator: c.operator, value: c.values.join(', ') };
  }

  // Each opening starts from the prefill (or an empty row).
  $effect(() => {
    if (!open) return;
    rows =
      prefill && prefill.conditions.length > 0
        ? prefill.conditions.slice(0, MAX_CONDITIONS).map(toRow)
        : [{ field: '', operator: 'equals', value: '' }];
    reason = prefill?.reason ?? '';
    expiry = DEFAULT_EXPIRY;
    expiryDate = '';
    errorText = '';
  });

  function valuesOf(row: Row): string[] {
    if (row.operator === 'in' || row.operator === 'cidr') {
      return row.value
        .split(',')
        .map((v) => v.trim())
        .filter(Boolean);
    }
    const v = row.value.trim();
    return v ? [v] : [];
  }

  const conditions = $derived<ExceptionCondition[]>(
    rows.map((r) => ({ field: r.field.trim(), operator: r.operator, values: valuesOf(r) })),
  );
  const valid = $derived(
    conditions.length > 0 &&
      conditions.every(
        (c) => FIELD_PATTERN.test(c.field) && c.values.length >= 1 && c.values.length <= 50,
      ),
  );

  function addRow() {
    if (rows.length >= MAX_CONDITIONS) return;
    rows = [...rows, { field: '', operator: 'equals', value: '' }];
  }

  function removeRow(index: number) {
    if (rows.length <= 1) return;
    rows = rows.filter((_, i) => i !== index);
  }

  async function submit() {
    if (!valid || submitting) return;
    submitting = true;
    errorText = '';
    try {
      const body: { conditions: ExceptionCondition[]; reason?: string; expiresAt: string | null } = {
        conditions,
        expiresAt: expiresAtOf(expiry, expiryDate),
      };
      if (reason.trim()) body.reason = reason.trim();
      const res = await sigmaAPI.createException(ruleId, organizationId, body);
      toastStore.success('Exception added');
      open = false;
      onCreated?.(res.exception);
    } catch (e) {
      errorText = e instanceof Error ? e.message : 'Failed to add exception';
    } finally {
      submitting = false;
    }
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="max-w-2xl">
    <Dialog.Header>
      <Dialog.Title>Add exception</Dialog.Title>
      <Dialog.Description>
        {#if ruleTitle}
          Matches of "{ruleTitle}" that fit all conditions below are skipped, so they create no
          detection and no notification.
        {:else}
          Matches that fit all conditions below are skipped, so they create no detection and no
          notification.
        {/if}
      </Dialog.Description>
    </Dialog.Header>

    <div data-dialog-scroll-body class="max-h-[60vh] space-y-4 overflow-y-auto py-2">
      <datalist id="{uid}-fields">
        {#each COMMON_FIELDS as f (f)}<option value={f}></option>{/each}
      </datalist>

      <div class="space-y-3">
        {#each rows as row, i (i)}
          <div class="flex flex-wrap items-end gap-2">
            <div class="min-w-[9rem] flex-1 space-y-1">
              {#if i === 0}<Label for="{uid}-field-{i}">Field</Label>{/if}
              <Input
                id="{uid}-field-{i}"
                list="{uid}-fields"
                aria-label="Field {i + 1}"
                placeholder="service"
                bind:value={row.field}
              />
            </div>
            <div class="space-y-1">
              {#if i === 0}<Label for="{uid}-op-{i}">Operator</Label>{/if}
              <SelectField
                id="{uid}-op-{i}"
                aria-label="Operator {i + 1}"
                class="h-10 w-36"
                value={row.operator}
                onValueChange={(v) => (row.operator = v as Row['operator'])}
                options={[
                  { value: 'equals', label: 'equals' },
                  { value: 'contains', label: 'contains' },
                  { value: 'in', label: 'is one of' },
                  { value: 'cidr', label: 'is in range' },
                ]}
              />
            </div>
            <div class="min-w-[10rem] flex-[2] space-y-1">
              {#if i === 0}<Label for="{uid}-value-{i}">Value</Label>{/if}
              <Input
                id="{uid}-value-{i}"
                aria-label="Value {i + 1}"
                placeholder={row.operator === 'cidr' ? '10.0.0.0/8, 192.0.2.7' : row.operator === 'in' ? 'a, b, c' : 'value'}
                bind:value={row.value}
              />
            </div>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Remove condition {i + 1}"
              disabled={rows.length <= 1}
              onclick={() => removeRow(i)}
            >
              <X aria-hidden="true" />
            </Button>
          </div>
        {/each}
        {#if rows.length < MAX_CONDITIONS}
          <Button variant="outline" size="sm" onclick={addRow}>
            <Plus aria-hidden="true" />
            Add condition
          </Button>
        {/if}
      </div>

      {#if conditions.every((c) => ['service', 'entity.host', 'hostname', 'level'].includes(c.field) && c.values.length > 0)}
        <p role="status" class="text-sm text-destructive-text">
          This silences the rule for everybody on that service or host. Add an address or a user to narrow it.
        </p>
      {/if}

      <div class="space-y-1">
        <Label for="{uid}-reason">Reason</Label>
        <Textarea id="{uid}-reason" rows={2} maxlength={500} bind:value={reason} placeholder="Why is this safe to ignore?" />
      </div>

      <ExceptionExpiry bind:choice={expiry} bind:date={expiryDate} />

      {#if errorText}
        <p role="alert" class="text-sm text-destructive-text">{errorText}</p>
      {/if}
    </div>

    <Dialog.Footer>
      <Button variant="outline" onclick={() => (open = false)} disabled={submitting}>Cancel</Button>
      <Button onclick={submit} disabled={!valid || !expiryIsValid(expiry, expiryDate) || submitting}>
        {#if submitting}<Spinner size="sm" class="mr-2" />{/if}
        Add exception
      </Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
