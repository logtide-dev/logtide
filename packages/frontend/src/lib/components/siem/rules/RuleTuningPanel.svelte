<!-- The values of a synced rule that can be changed on top of its source: a form for a dialog. -->
<script lang="ts">
  import { untrack } from 'svelte';
  import { SIGMA_LEVELS, type SigmaLevel, type SigmaRuleDetail } from '@logtide/shared';
  import { sigmaTuningAPI, type RuleOverrideInput } from '$lib/api/sigma-tuning';
  import { projectsAPI } from '$lib/api/projects';
  import { toastStore } from '$lib/stores/toast';
  import { ChannelSelector } from '$lib/components/notification-channels';
  import { Button } from '$lib/components/ui/button';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { SelectField } from '$lib/components/ui/select';
  import { Textarea } from '$lib/components/ui/textarea';
  import { severityLabel } from '$lib/utils/severity';

  interface Props {
    rule: SigmaRuleDetail;
    organizationId: string;
    /** Called with the rule as it is after saving. */
    onChanged: (rule: SigmaRuleDetail) => void;
    onCancel: () => void;
  }

  let { rule, organizationId, onChanged, onCancel }: Props = $props();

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
  let error = $state('');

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
</script>

<form
  class="space-y-4"
  onsubmit={(e) => {
    e.preventDefault();
    save();
  }}
>
  <div data-dialog-scroll-body class="-mx-1 max-h-[60vh] space-y-4 overflow-y-auto px-1 py-1">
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
  </div>
  <Dialog.Footer>
    <Button type="button" variant="outline" onclick={onCancel} disabled={saving}>Cancel</Button>
    <Button type="submit" disabled={saving}>Save changes</Button>
  </Dialog.Footer>
</form>
