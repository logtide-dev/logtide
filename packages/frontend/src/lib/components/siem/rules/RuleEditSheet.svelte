<!--
  The values of a rule that are set here and not in its text, in a side panel and saved together:
  its state, the time between notices, who is told, and what a synced rule lets change on top of its source.
-->
<script lang="ts">
  import { untrack } from 'svelte';
  import { SIGMA_LEVELS, type SigmaLevel, type SigmaRuleDetail, type SigmaRuleState } from '@logtide/shared';
  import { sigmaAPI } from '$lib/api/sigma';
  import { sigmaTuningAPI } from '$lib/api/sigma-tuning';
  import { notificationChannelsAPI } from '$lib/api/notification-channels';
  import { toastStore } from '$lib/stores/toast';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import EditSheet from '$lib/components/app/EditSheet.svelte';
  import { ChannelSelector } from '$lib/components/notification-channels';
  import WillNotify from '$lib/components/notification-channels/WillNotify.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { SelectField } from '$lib/components/ui/select';
  import { Textarea } from '$lib/components/ui/textarea';
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { severityLabel } from '$lib/utils/severity';
  import RuleStateField from './RuleStateField.svelte';
  import { noticeOptions } from './notice-time';
  import { RULE_STATE_OPTIONS } from './rule-states';

  interface Props {
    open: boolean;
    rule: SigmaRuleDetail;
    organizationId: string;
    projects: Array<{ id: string; name: string }>;
    /** Called with the rule as it is after a save, also after one that stopped half way. */
    onSaved: (rule: SigmaRuleDetail) => void;
    /** Shows what the rule did in test, where that is due, before it goes on with the save. */
    onProduction: (save: () => Promise<void>) => void;
    onEditYaml: () => void;
  }

  let { open = $bindable(false), rule, organizationId, projects, onSaved, onProduction, onEditYaml }: Props = $props();

  const uid = $props.id();

  /** Rules a sync writes over: their values are changed on top of the source. */
  const synced = $derived(rule.source === 'sigmahq' || rule.source === 'pack');
  const override = $derived(rule.override ?? null);
  const sourceLevel = $derived((rule.original?.level ?? rule.level) as SigmaLevel);
  const sourceRecipients = $derived((rule.original ? rule.original.emailRecipients : rule.emailRecipients) ?? []);

  interface Form {
    state: SigmaRuleState;
    /** Empty for the default. */
    cooldown: string;
    channelIds: string[];
    level: string;
    chooseProjects: boolean;
    projectIds: string[];
    chooseRecipients: boolean;
    recipients: string;
    chooseChannels: boolean;
    notes: string;
  }

  const read = (r: SigmaRuleDetail): Form => ({
    state: r.state,
    cooldown: r.notices?.cooldownSeconds == null ? '' : String(r.notices.cooldownSeconds),
    channelIds: [...(r.override?.channelIds ?? [])],
    level: r.override?.level ?? '',
    chooseProjects: !!r.override?.projectIds,
    projectIds: [...(r.override?.projectIds ?? [])],
    chooseRecipients: !!r.override?.emailRecipients,
    recipients: r.override?.emailRecipients?.join(', ') ?? '',
    chooseChannels: !!r.override?.channelIds,
    notes: r.override?.notes ?? '',
  });

  let form = $state<Form>(untrack(() => read(rule)));
  /** What is stored, as the form writes it. */
  let stored = $state<Form>(untrack(() => read(rule)));
  let saving = $state(false);
  let error = $state('');
  let resetOpen = $state(false);
  let sheet = $state<ReturnType<typeof EditSheet> | null>(null);
  /** The channels of a rule that is not synced are asked for: until they are here they cannot be changed. */
  let channels = $state<'ready' | 'loading' | 'failed'>('ready');

  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  const dirty = $derived(open && !same(form, stored));

  // It starts from the stored values when it opens, and only then: a refresh of
  // the page must not wipe what is being typed.
  $effect.pre(() => {
    if (!open) return;
    untrack(() => {
      form = read(rule);
      stored = read(rule);
      error = '';
      channels = 'ready';
      if (!synced && !override?.channelIds) void loadChannels(rule.id);
    });
  });

  async function loadChannels(id: string) {
    channels = 'loading';
    try {
      const ids = (await notificationChannelsAPI.getSigmaRuleChannels(id)).map((c) => c.id);
      if (rule.id !== id) return;
      form.channelIds = ids;
      stored.channelIds = [...ids];
      channels = 'ready';
    } catch {
      if (rule.id === id) channels = 'failed';
    }
  }

  function toggleProject(id: string, checked: boolean) {
    form.projectIds = checked ? [...new Set([...form.projectIds, id])] : form.projectIds.filter((p) => p !== id);
  }

  const emails = () =>
    form.recipients
      .split(/[\s,;]+/)
      .map((v) => v.trim())
      .filter(Boolean);

  const tuning = (f: Form) => [f.level, f.chooseProjects, f.projectIds, f.chooseRecipients, f.recipients, f.chooseChannels, f.channelIds, f.notes];

  function save() {
    if (saving || !dirty) return;
    if (form.chooseProjects && form.projectIds.length === 0) {
      error = 'Choose at least one project, or switch the rule off.';
      return;
    }
    if (form.state === 'production' && stored.state !== 'production') onProduction(store);
    else void store();
  }

  async function store() {
    const next = $state.snapshot(form) as Form;
    const before = $state.snapshot(stored) as Form;
    let latest = rule;
    let part = false;
    saving = true;
    error = '';
    try {
      // The values first: a rule never goes to production with the old ones.
      if (synced && !same(tuning(next), tuning(before))) {
        latest = (
          await sigmaTuningAPI.setOverride(rule.id, organizationId, {
            level: (next.level || null) as SigmaLevel | null,
            projectIds: next.chooseProjects ? next.projectIds : null,
            notes: next.notes.trim() || null,
            emailRecipients: next.chooseRecipients ? emails() : null,
            channelIds: next.chooseChannels ? next.channelIds : null,
          })
        ).rule;
        part = true;
        stored = { ...next, state: before.state, cooldown: before.cooldown };
      }
      const cooldownSeconds = next.cooldown === '' ? null : Number(next.cooldown);
      const change = {
        ...(!synced && !same(next.channelIds, before.channelIds) && { channelIds: next.channelIds }),
        ...(next.cooldown !== before.cooldown && { noticeCooldownSeconds: cooldownSeconds }),
        ...(next.state !== before.state && { state: next.state }),
      };
      if (Object.keys(change).length > 0) await sigmaAPI.updateRule(rule.id, { organizationId, ...change });
      open = false;
      toastStore.success(synced ? 'Changes saved. A sync keeps them.' : 'Changes saved');
      onSaved({
        ...latest,
        state: next.state,
        enabled: next.state === 'production',
        notices: latest.notices && { ...latest.notices, cooldownSeconds },
      });
    } catch (e) {
      const why = e instanceof Error ? e.message : 'Could not save the changes';
      error = part ? `The state and the time between notices are not saved: ${why}. The rest is.` : why;
      if (part) onSaved(latest);
    } finally {
      saving = false;
    }
  }

  async function reset() {
    try {
      const res = await sigmaTuningAPI.resetOverride(rule.id, organizationId);
      open = false;
      toastStore.success('Back to the original values');
      onSaved(res.rule);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not reset the rule');
      throw e;
    }
  }

  const GROUP = 'space-y-3 border-b pb-5 last:border-b-0 last:pb-0';
  const CHECK = 'flex items-center gap-2 text-sm max-md:min-h-11';
</script>

<EditSheet
  bind:this={sheet}
  bind:open
  title="How it behaves"
  description={synced
    ? `This rule comes from ${rule.source === 'sigmahq' ? 'SigmaHQ' : 'a detection pack'}, and a sync keeps what you change here. To change what it looks for, duplicate it as custom.`
    : undefined}
  {dirty}
  busy={saving}
>
  <div class="space-y-5">
    <section class={GROUP} aria-label="State and severity">
      <div class="space-y-1">
        <span class="text-sm font-medium" aria-hidden="true">State</span>
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
          <RuleStateField rule={{ ...rule, state: form.state }} disabled={saving} onChange={(next) => (form.state = next)} />
          <span class="text-muted-foreground">{RULE_STATE_OPTIONS.find((o) => o.value === form.state)?.hint}.</span>
        </div>
      </div>
      <div class="space-y-1">
        {#if synced}
          <Label for="{uid}-level">Severity</Label>
          <SelectField
            id="{uid}-level"
            class="w-full max-w-xs max-md:h-11"
            bind:value={form.level}
            options={[
              { value: '', label: `Original (${severityLabel(sourceLevel)})` },
              ...SIGMA_LEVELS.map((l) => ({ value: l, label: severityLabel(l) })),
            ]}
          />
        {:else}
          <span class="text-sm font-medium">Severity</span>
          <div class="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
            <span>
              {severityLabel(rule.level)}. It is in the text of the rule{rule.editable ? ', as level' : ', which cannot be changed here'}.
            </span>
            {#if rule.editable}
              <Button variant="outline" size="sm" class="max-md:h-11" onclick={() => sheet?.leave(onEditYaml)}>Edit YAML</Button>
            {/if}
          </div>
        {/if}
      </div>
    </section>

    <section class={GROUP} aria-label="Notices">
      <!-- Missing while a server of the version before is still answering. -->
      {#if rule.notices}
        <div class="space-y-1">
          <Label for="{uid}-cooldown">Time between notices</Label>
          <SelectField
            id="{uid}-cooldown"
            class="w-full max-w-xs max-md:h-11"
            aria-describedby="{uid}-cooldown-help"
            bind:value={form.cooldown}
            options={noticeOptions(rule.notices.cooldownSeconds)}
          />
          <p id="{uid}-cooldown-help" class="text-sm text-muted-foreground">
            One notice at most in this time. Matches are recorded anyway, and a new critical incident is always told.
          </p>
        </div>
      {/if}
      <fieldset class="space-y-2">
        <legend class="mb-1 text-sm font-medium">Who is told</legend>
        {#if synced}
          <label class={CHECK}>
            <Checkbox checked={form.chooseChannels} onCheckedChange={(v) => (form.chooseChannels = v === true)} />
            Use my own notification destinations
          </label>
        {/if}
        {#if channels === 'failed'}
          <p role="alert" class="text-sm text-destructive-text">The destinations of this rule could not be loaded, so they cannot be changed now.</p>
          <Button variant="outline" size="sm" class="max-md:h-11" onclick={() => loadChannels(rule.id)}>Retry</Button>
        {:else if !synced || form.chooseChannels}
          <ChannelSelector
            selectedIds={form.channelIds}
            onSelectionChange={(ids) => (form.channelIds = ids)}
            disabled={channels === 'loading'}
            placeholder="Select destinations"
          />
        {/if}
        <WillNotify eventType="sigma" projectId={rule.projectId} channelIds={!synced || form.chooseChannels ? form.channelIds : []} />
        {#if synced}
          <label class={CHECK}>
            <Checkbox checked={form.chooseRecipients} onCheckedChange={(v) => (form.chooseRecipients = v === true)} />
            Use my own email recipients
          </label>
          {#if form.chooseRecipients}
            <Input aria-label="Email recipients" bind:value={form.recipients} placeholder="ops@example.com, soc@example.com" />
          {:else if sourceRecipients.length > 0}
            <p class="break-all text-xs text-muted-foreground">Original: {sourceRecipients.join(', ')}</p>
          {/if}
        {/if}
      </fieldset>
    </section>

    {#if synced}
      <section class={GROUP} aria-label="Projects and notes">
        <fieldset class="space-y-2">
          <legend class="mb-1 text-sm font-medium">Projects</legend>
          <label class={CHECK}>
            <Checkbox checked={form.chooseProjects} onCheckedChange={(v) => (form.chooseProjects = v === true)} />
            Run only in the projects I choose
          </label>
          {#if form.chooseProjects}
            <div class="max-h-48 space-y-2 overflow-y-auto rounded-md border p-3">
              {#each projects as p (p.id)}
                <label class={CHECK}>
                  <Checkbox checked={form.projectIds.includes(p.id)} onCheckedChange={(v) => toggleProject(p.id, v === true)} />
                  {p.name}
                </label>
              {:else}
                <p class="text-sm text-muted-foreground">No projects to choose from.</p>
              {/each}
            </div>
          {/if}
        </fieldset>
        <div class="space-y-1">
          <Label for="{uid}-notes">Notes</Label>
          <Textarea id="{uid}-notes" rows={3} maxlength={5000} bind:value={form.notes} placeholder="Why it was changed" />
        </div>
      </section>
    {/if}
  </div>

  {#snippet footer()}
    {#if error}<p role="alert" class="w-full text-sm text-destructive-text">{error}</p>{/if}
    {#if override}
      <Button variant="ghost" size="sm" class="max-md:h-11" disabled={saving} onclick={() => (resetOpen = true)}>Reset to original</Button>
    {/if}
    <div class="ml-auto flex gap-2">
      <Button variant="outline" size="sm" class="max-md:h-11" disabled={saving} onclick={() => sheet?.leave()}>Cancel</Button>
      <Button size="sm" class="max-md:h-11" disabled={saving || !dirty} onclick={save} {@attach shortcutKey(PAGE_KEYS.save, 'Save changes')}>
        Save changes
      </Button>
    </div>
  {/snippet}
</EditSheet>

<ConfirmDialog
  bind:open={resetOpen}
  title="Reset to original"
  description="Severity, projects, recipients, time between notices and notes of this rule go back to the values of its source. This cannot be undone."
  confirmLabel="Reset rule"
  onConfirm={reset}
/>
