<!-- Everything about a rule that is set here and not in its text: a row each, with what it is now and how to change it. -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { SigmaLevel, SigmaRuleDetail, SigmaRuleState } from '@logtide/shared';
  import { sigmaTuningAPI } from '$lib/api/sigma-tuning';
  import { projectsAPI } from '$lib/api/projects';
  import { toastStore } from '$lib/stores/toast';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import WillNotify from '$lib/components/notification-channels/WillNotify.svelte';
  import * as Dialog from '$lib/components/ui/dialog';
  import { Button } from '$lib/components/ui/button';
  import { severityLabel } from '$lib/utils/severity';
  import RuleExceptionsPanel from './RuleExceptionsPanel.svelte';
  import RuleNoticeField from './RuleNoticeField.svelte';
  import RuleStateField from './RuleStateField.svelte';
  import RuleTuningPanel from './RuleTuningPanel.svelte';
  import WebhookAddressNotice from './WebhookAddressNotice.svelte';
  import { RULE_STATE_OPTIONS } from './rule-states';

  interface Props {
    rule: SigmaRuleDetail;
    organizationId: string;
    /** Owners and admins tune rules; members only read the tuning. */
    canManage: boolean;
    /** A change of state is on its way. */
    moving?: boolean;
    /** Notification channels of the rule itself. */
    channelIds: string[];
    exceptionsVersion: number;
    onState: (state: SigmaRuleState) => void;
    /** Called with the rule as it is after a change of its tuning. */
    onChanged: (rule: SigmaRuleDetail) => void;
    onCooldown: (seconds: number | null) => void;
    onEditYaml: () => void;
    onEditDestinations: () => void;
    onConverted: (rule: SigmaRuleDetail) => void;
  }

  let {
    rule,
    organizationId,
    canManage,
    moving = false,
    channelIds,
    exceptionsVersion,
    onState,
    onChanged,
    onCooldown,
    onEditYaml,
    onEditDestinations,
    onConverted,
  }: Props = $props();

  let formOpen = $state(false);
  let resetOpen = $state(false);
  let projects = $state<Array<{ id: string; name: string }> | null>(null);

  /** Rules a sync writes over: their values are changed on top of the source. */
  const synced = $derived(rule.source === 'sigmahq' || rule.source === 'pack');
  // A refresh replaces the rule object: the list of exceptions must not start over for that.
  const ruleId = $derived(rule.id);
  const override = $derived(rule.override ?? null);
  const sourceLevel = $derived((rule.original?.level ?? rule.level) as SigmaLevel);
  const projectIds = $derived(override?.projectIds ?? (rule.projectId ? [rule.projectId] : null));
  /** An empty list of its own means nobody; without one the source decides. */
  const emails = $derived(override?.emailRecipients ?? rule.emailRecipients ?? []);

  const needsProjects = $derived(projectIds !== null);
  $effect(() => {
    if (!needsProjects) return;
    projectsAPI
      .getProjects(organizationId)
      .then((res) => (projects = res.projects.map((p) => ({ id: p.id, name: p.name }))))
      .catch(() => (projects = []));
  });
  const projectNames = $derived.by(() => {
    if (!projectIds) return 'All projects';
    if (!projects) return 'Loading projects';
    return projectIds.map((id) => projects!.find((p) => p.id === id)?.name ?? 'Unknown project').join(', ');
  });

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

  // svelte-check sees two copies of the Snippet type.
  const asSnippet = (s: unknown) => s as Snippet;
  const ROW = 'grid gap-x-4 gap-y-1.5 px-3 py-3 sm:grid-cols-[10rem_minmax(0,1fr)]';
  const VALUE = 'flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2';
</script>

{#snippet title()}<h2 class="font-medium">Tuning</h2>{/snippet}
{#snippet change()}
  <Button variant="outline" size="sm" class="max-md:h-11" onclick={() => (formOpen = true)}>Change values</Button>
{/snippet}

<ListPanel
  label="Tuning"
  heading={asSnippet(title)}
  note={canManage
    ? synced
      ? 'A sync keeps what you change here'
      : undefined
    : 'Only owners and admins can change a rule.'}
  controls={canManage && synced ? asSnippet(change) : undefined}
>
  <div class="-m-3 divide-y divide-border text-sm">
    <dl class="divide-y divide-border">
      <div class={ROW}>
        <dt class="text-muted-foreground">State</dt>
        <dd class={VALUE}>
          <RuleStateField {rule} disabled={moving || !canManage} onChange={onState} />
          <span class="text-muted-foreground">{RULE_STATE_OPTIONS.find((o) => o.value === rule.state)?.hint}.</span>
        </dd>
      </div>

      <div class={ROW}>
        <dt class="text-muted-foreground">Severity</dt>
        <dd class="min-w-0 space-y-2">
          <div class={VALUE}>
            <SeverityBadge kind="severity" value={rule.level} />
            <span class="text-muted-foreground">
              {#if override?.level}
                Changed here. Its source says {severityLabel(sourceLevel)}.
              {:else if synced}
                As its source says.
              {:else if rule.editable}
                It is in the text of the rule, as level.
              {:else}
                It is in the text of the rule, which cannot be changed here.
              {/if}
            </span>
            {#if !synced && rule.editable && canManage}
              <Button variant="outline" size="sm" class="max-md:h-11" onclick={onEditYaml}>Edit YAML</Button>
            {/if}
          </div>
          {#if override?.sourceLevelChanged}
            <p role="status" class="rounded-md border border-warning/50 bg-warning/10 px-3 py-2">
              The source changed the severity of this rule since you changed it. It is now
              {severityLabel(sourceLevel)}; your {severityLabel(override.level ?? sourceLevel)} still applies.
            </p>
          {/if}
        </dd>
      </div>

      <div class={ROW}>
        <dt class="text-muted-foreground">Runs in</dt>
        <dd class="min-w-0 break-words">{projectNames}</dd>
      </div>

      <!-- Missing while a server of the version before is still answering. -->
      {#if rule.notices}
        <div class={ROW}>
          <dt class="text-muted-foreground">Time between notices</dt>
          <dd class="min-w-0">
            <RuleNoticeField ruleId={rule.id} {organizationId} notices={rule.notices} {canManage} onSaved={onCooldown} />
          </dd>
        </div>
      {/if}

      <div class={ROW}>
        <dt class="text-muted-foreground">Destinations</dt>
        <dd class="min-w-0 space-y-2">
          {#if rule.webhookUrl}<WebhookAddressNotice {rule} {canManage} {onConverted} />{/if}
          <div class={VALUE}>
            <WillNotify eventType="sigma" projectId={rule.projectId} channelIds={override?.channelIds ?? channelIds} />
            {#if canManage}
              <Button
                variant="outline"
                size="sm"
                class="max-md:h-11"
                onclick={() => (override?.channelIds ? (formOpen = true) : onEditDestinations())}
              >
                Edit destinations
              </Button>
            {/if}
          </div>
          {#if emails.length > 0 || override?.emailRecipients}
            <p class="break-words">Email recipients: {emails.join(', ') || 'nobody'}</p>
          {/if}
          {#if rule.linkedAlert}
            <p>
              This rule also has an alert rule of its own, <a class="underline underline-offset-2" href="/dashboard/alerts">{rule.linkedAlert.name}</a>.
              {#if rule.linkedAlert.pausedByState}
                It is paused because this rule is not in Production, and resumes when the rule comes back.
              {:else if rule.linkedAlert.enabled}
                It is on.
              {:else}
                It is turned off.
              {/if}
            </p>
          {/if}
        </dd>
      </div>

      {#if override?.notes}
        <div class={ROW}>
          <dt class="text-muted-foreground">Notes</dt>
          <dd class="min-w-0 whitespace-pre-wrap break-words">{override.notes}</dd>
        </div>
      {/if}
    </dl>

    {#if override}
      <div class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-3 py-2 text-muted-foreground">
        <p>Changed here <Timestamp value={override.updatedAt} relative />.</p>
        {#if canManage}
          <Button variant="ghost" size="sm" class="max-md:h-11" onclick={() => (resetOpen = true)}>Reset to original</Button>
        {/if}
      </div>
    {/if}

    <div class="px-3 py-3">
      <RuleExceptionsPanel {organizationId} {ruleId} ruleTitle={rule.title} {canManage} version={exceptionsVersion} />
    </div>
  </div>
</ListPanel>

{#if canManage && synced}
  <Dialog.Root bind:open={formOpen}>
    <Dialog.Content class="max-w-2xl">
      <Dialog.Header>
        <Dialog.Title>Change values</Dialog.Title>
        <Dialog.Description>
          This rule comes from {rule.source === 'sigmahq' ? 'SigmaHQ' : 'a detection pack'}, and a sync keeps what you change
          here. To change what it looks for, duplicate it as a custom rule.
        </Dialog.Description>
      </Dialog.Header>
      <RuleTuningPanel
        {rule}
        {organizationId}
        onChanged={(next) => {
          formOpen = false;
          onChanged(next);
        }}
        onCancel={() => (formOpen = false)}
      />
    </Dialog.Content>
  </Dialog.Root>
{/if}

<ConfirmDialog
  bind:open={resetOpen}
  title="Reset to original"
  description="Severity, projects, recipients, time between notices and notes of this rule go back to the values of its source. This cannot be undone."
  confirmLabel="Reset rule"
  onConfirm={reset}
/>
