<script lang="ts">
  import { untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { SIGMA_LEVELS, type SigmaLevel, type SigmaRuleDetail } from '@logtide/shared';
  import { sigmaTuningAPI, type RuleOverrideInput } from '$lib/api/sigma-tuning';
  import { projectsAPI } from '$lib/api/projects';
  import { toastStore } from '$lib/stores/toast';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { ChannelSelector } from '$lib/components/notification-channels';
  import { Button } from '$lib/components/ui/button';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { SelectField } from '$lib/components/ui/select';
  import { Textarea } from '$lib/components/ui/textarea';
  import { severityLabel } from '$lib/utils/severity';

  interface Props {
    rule: SigmaRuleDetail;
    organizationId: string;
    /** Owners and admins tune rules; members only read the tuning. */
    canManage: boolean;
    /** Called with the rule as it is after saving or resetting. */
    onChanged: (rule: SigmaRuleDetail) => void;
  }

  let { rule, organizationId, canManage, onChanged }: Props = $props();

  const uid = $props.id();

  let projects = $state<Array<{ id: string; name: string }>>([]);
  let level = $state('');
  let chooseProjects = $state(false);
  let projectIds = $state<string[]>([]);
  let notes = $state('');
  let chooseRecipients = $state(false);
  let recipients = $state('');
  let chooseChannels = $state(false);
  let channelIds = $state<string[]>([]);
  let saving = $state(false);
  let duplicating = $state(false);
  let error = $state('');
  let resetOpen = $state(false);

  const override = $derived(rule.override ?? null);
  const sourceLevel = $derived((rule.original?.level ?? rule.level) as SigmaLevel);
  const sourceRecipients = $derived(
    (rule.original ? rule.original.emailRecipients : rule.emailRecipients) ?? [],
  );

  // The form starts from the stored tuning, and again only when that changes:
  // a refresh of the page must not wipe what is being typed.
  const stored = $derived(`${rule.id}:${override?.updatedAt ?? ''}`);
  $effect(() => {
    stored;
    untrack(fillForm);
  });

  function fillForm() {
    level = override?.level ?? '';
    chooseProjects = !!override?.projectIds;
    projectIds = override?.projectIds ?? [];
    notes = override?.notes ?? '';
    chooseRecipients = !!override?.emailRecipients;
    recipients = override?.emailRecipients?.join(', ') ?? '';
    chooseChannels = !!override?.channelIds;
    channelIds = override?.channelIds ?? [];
    error = '';
  }

  $effect(() => {
    projectsAPI
      .getProjects(organizationId)
      .then((res) => (projects = res.projects.map((p) => ({ id: p.id, name: p.name }))))
      .catch(() => (projects = []));
  });

  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? 'Unknown project';

  function toggleProject(id: string, checked: boolean) {
    projectIds = checked ? [...new Set([...projectIds, id])] : projectIds.filter((p) => p !== id);
  }

  const emails = () =>
    recipients
      .split(/[\s,;]+/)
      .map((v) => v.trim())
      .filter(Boolean);

  async function save() {
    if (saving) return;
    if (chooseProjects && projectIds.length === 0) {
      error = 'Choose at least one project, or switch the rule off.';
      return;
    }
    const input: RuleOverrideInput = {
      level: (level || null) as SigmaLevel | null,
      projectIds: chooseProjects ? projectIds : null,
      notes: notes.trim() || null,
      emailRecipients: chooseRecipients ? emails() : null,
      channelIds: chooseChannels ? channelIds : null,
    };
    saving = true;
    error = '';
    try {
      const res = await sigmaTuningAPI.setOverride(rule.id, organizationId, input);
      toastStore.success('Changes saved. A sync keeps them.');
      onChanged(res.rule);
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not save the changes';
    } finally {
      saving = false;
    }
  }

  async function reset() {
    try {
      const res = await sigmaTuningAPI.resetOverride(rule.id, organizationId);
      toastStore.success('Back to the original values');
      onChanged(res.rule);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not reset the rule');
      throw e;
    }
  }

  async function duplicate() {
    duplicating = true;
    try {
      const res = await sigmaTuningAPI.duplicate(rule.id, organizationId);
      toastStore.success('Custom copy created, switched off until you enable it');
      await goto(`/dashboard/security/rules/${res.rule.id}`);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not copy the rule');
    } finally {
      duplicating = false;
    }
  }
</script>

<div class="space-y-4">
  <p class="max-w-3xl text-sm text-muted-foreground">
    This rule comes from {rule.source === 'sigmahq' ? 'SigmaHQ' : 'a detection pack'}. You can change the values
    below and a sync keeps your changes. To change what it looks for, make a custom copy.
  </p>

  {#if override?.sourceLevelChanged}
    <p role="status" class="rounded-md border border-warning/50 bg-warning/10 px-3 py-2 text-sm">
      The source changed the severity of this rule since you changed it. It is now
      {severityLabel(sourceLevel)}; your {severityLabel(override.level ?? sourceLevel)} still applies.
    </p>
  {/if}

  {#if !canManage}
    {#if !override}
      <p class="text-sm">Nothing has been changed here.</p>
    {:else}
      <dl class="grid gap-3 text-sm sm:grid-cols-2">
        {#if override.level}
          <div>
            <dt class="text-muted-foreground">Severity</dt>
            <dd>{severityLabel(override.level)} (original: {severityLabel(sourceLevel)})</dd>
          </div>
        {/if}
        {#if override.projectIds}
          <div>
            <dt class="text-muted-foreground">Runs in</dt>
            <dd>{override.projectIds.map(projectName).join(', ')}</dd>
          </div>
        {/if}
        {#if override.emailRecipients}
          <div>
            <dt class="text-muted-foreground">Email recipients</dt>
            <dd class="break-all">{override.emailRecipients.join(', ') || 'Nobody'}</dd>
          </div>
        {/if}
        {#if override.notes}
          <div class="sm:col-span-2">
            <dt class="text-muted-foreground">Notes</dt>
            <dd class="whitespace-pre-wrap break-words">{override.notes}</dd>
          </div>
        {/if}
      </dl>
    {/if}
  {:else}
    <form
      class="max-w-2xl space-y-4"
      onsubmit={(e) => {
        e.preventDefault();
        save();
      }}
    >
      <div class="space-y-1">
        <Label for="{uid}-level">Severity</Label>
        <SelectField
          id="{uid}-level"
          class="h-10 w-full max-w-xs"
          bind:value={level}
          options={[
            { value: '', label: `Original (${severityLabel(sourceLevel)})` },
            ...SIGMA_LEVELS.map((l) => ({ value: l, label: severityLabel(l) })),
          ]}
        />
      </div>

      <fieldset class="space-y-2">
        <legend class="text-sm font-medium">Projects</legend>
        <label class="flex items-center gap-2 text-sm">
          <Checkbox checked={chooseProjects} onCheckedChange={(v) => (chooseProjects = v === true)} />
          Run only in the projects I choose
        </label>
        {#if chooseProjects}
          <div class="max-h-48 space-y-2 overflow-y-auto rounded-md border p-3">
            {#each projects as p (p.id)}
              <label class="flex items-center gap-2 text-sm">
                <Checkbox
                  checked={projectIds.includes(p.id)}
                  onCheckedChange={(v) => toggleProject(p.id, v === true)}
                />
                {p.name}
              </label>
            {:else}
              <p class="text-sm text-muted-foreground">No projects to choose from.</p>
            {/each}
          </div>
        {/if}
      </fieldset>

      <fieldset class="space-y-2">
        <legend class="text-sm font-medium">Who is told</legend>
        <label class="flex items-center gap-2 text-sm">
          <Checkbox checked={chooseRecipients} onCheckedChange={(v) => (chooseRecipients = v === true)} />
          Use my own email recipients
        </label>
        {#if chooseRecipients}
          <Input aria-label="Email recipients" bind:value={recipients} placeholder="ops@example.com, soc@example.com" />
        {:else if sourceRecipients.length > 0}
          <p class="break-all text-xs text-muted-foreground">Original: {sourceRecipients.join(', ')}</p>
        {/if}
        <label class="flex items-center gap-2 text-sm">
          <Checkbox checked={chooseChannels} onCheckedChange={(v) => (chooseChannels = v === true)} />
          Use my own notification channels
        </label>
        {#if chooseChannels}
          <ChannelSelector selectedIds={channelIds} onSelectionChange={(ids) => (channelIds = ids)} placeholder="Select channels" />
        {/if}
      </fieldset>

      <div class="space-y-1">
        <Label for="{uid}-notes">Notes</Label>
        <Textarea id="{uid}-notes" rows={3} maxlength={5000} bind:value={notes} placeholder="Why it was changed" />
      </div>

      {#if error}
        <p role="alert" class="text-sm text-destructive-text">{error}</p>
      {/if}

      <div class="flex flex-wrap gap-2">
        <Button type="submit" disabled={saving}>Save changes</Button>
        {#if override}
          <Button variant="outline" onclick={() => (resetOpen = true)}>Reset to original</Button>
        {/if}
        <Button variant="outline" disabled={duplicating} onclick={duplicate}>Duplicate as custom</Button>
      </div>
    </form>
  {/if}

  {#if override}
    <p class="text-xs text-muted-foreground">Changed <Timestamp value={override.updatedAt} relative />.</p>
  {/if}
</div>

<ConfirmDialog
  bind:open={resetOpen}
  title="Reset to original"
  description="Severity, projects, recipients, time between notices and notes of this rule go back to the values of its source. This cannot be undone."
  confirmLabel="Reset rule"
  onConfirm={reset}
/>
