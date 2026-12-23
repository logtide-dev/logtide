<!-- What a rule does when it finds something, to be read: a line per value. They are changed in the side panel. -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { SigmaLevel, SigmaRuleDetail } from '@logtide/shared';
  import type { NotificationRoutingPreview } from '$lib/api/notification-routing';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import Notice from '$lib/components/app/Notice.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import WillNotify from '$lib/components/notification-channels/WillNotify.svelte';
  import { Button } from '$lib/components/ui/button';
  import { severityLabel } from '$lib/utils/severity';
  import RuleExceptionsPanel from './RuleExceptionsPanel.svelte';
  import WebhookAddressNotice from './WebhookAddressNotice.svelte';
  import { noticePace } from './notice-time';
  import { RULE_STATE_OPTIONS } from './rule-states';
  import { ALL_PROJECTS } from './rule-projects';
  import { whoIsTold } from './who-is-told';

  interface Props {
    rule: SigmaRuleDetail;
    organizationId: string;
    /** Owners and admins change the values; members read them. */
    canManage: boolean;
    /** Notification channels of the rule itself. */
    channelIds: string[];
    /** The projects it runs in, in words. */
    projects: string;
    exceptionsVersion: number;
    onEdit: () => void;
    onConverted: (rule: SigmaRuleDetail) => void;
  }

  let { rule, organizationId, canManage, channelIds, projects, exceptionsVersion, onEdit, onConverted }: Props = $props();

  // A refresh replaces the rule object: the list of exceptions must not start over for that.
  const ruleId = $derived(rule.id);
  const override = $derived(rule.override ?? null);
  const stateText = $derived(RULE_STATE_OPTIONS.find((o) => o.value === rule.state));
  const sourceLevel = $derived((rule.original?.level ?? rule.level) as SigmaLevel);
  /** An empty list of its own means nobody; without one the source decides. */
  const emails = $derived(override?.emailRecipients ?? rule.emailRecipients ?? []);
  let exceptions = $state<number | null>(null);
  const exceptionCount = $derived(exceptions ?? rule.exceptionCount ?? 0);

  // svelte-check sees two copies of the Snippet type.
  const asSnippet = (s: unknown) => s as Snippet;
</script>

{#snippet title()}<h2 class="font-medium">How it behaves</h2>{/snippet}
{#snippet edit()}<Button variant="outline" size="sm" class="max-md:h-11" onclick={onEdit}>Edit</Button>{/snippet}
{#snippet told(preview: NotificationRoutingPreview | null, failed: boolean)}
  {whoIsTold(preview, failed)}{#if preview && (preview.destinations.length > 0 || preview.fallback)}{#if rule.notices}, {noticePace(rule.notices.cooldownSeconds)}{/if}{#if rule.state !== 'production'}, once it is in Production{/if}{/if}.
{/snippet}

<ListPanel
  label="How it behaves"
  heading={asSnippet(title)}
  note={canManage ? undefined : 'Only owners and admins can change a rule.'}
  controls={canManage ? asSnippet(edit) : undefined}
>
  <div class="space-y-3 text-sm">
    {#if rule.webhookUrl}<WebhookAddressNotice {rule} {canManage} {onConverted} />{/if}
    {#if override?.sourceLevelChanged}
      <Notice compact tone="warning">
        <p>
          The source changed the severity of this rule since you changed it. It is now {severityLabel(sourceLevel)}; your
          {severityLabel(override.level ?? sourceLevel)} still applies.
        </p>
      </Notice>
    {/if}
    <dl class="grid gap-x-4 gap-y-1.5 sm:grid-cols-[8rem_minmax(0,1fr)] [&_dd]:min-w-0 [&_dd]:break-words [&_dd]:max-sm:mb-1.5 [&_dt]:text-muted-foreground">
      <dt>State</dt>
      <dd><span class="font-medium">{stateText?.label}.</span> {stateText?.hint}.</dd>
      <dt>Severity</dt>
      <dd>{severityLabel(rule.level)}{override?.level ? `, changed here. Its source says ${severityLabel(sourceLevel)}` : ''}.</dd>
      <dt>Tells</dt>
      <dd>
        <WillNotify eventType="sigma" projectId={rule.projectId} channelIds={override?.channelIds ?? channelIds} children={told as unknown as Snippet<[NotificationRoutingPreview | null, boolean]>} />
        {#if emails.length > 0 || override?.emailRecipients}<span class="block">Email recipients: {emails.join(', ') || 'nobody'}</span>{/if}
        {#if rule.notices?.held > 0}
          <span class="block text-muted-foreground">
            {rule.notices.held.toLocaleString('en-US')}
            {rule.notices.held === 1 ? 'notice' : 'notices'} held back since the last one{#if rule.notices.lastHeldAt}, the latest
              <Timestamp value={rule.notices.lastHeldAt} relative />{/if}. The next notice will say so.
          </span>
        {/if}
      </dd>
      <dt>Runs in</dt>
      <dd>{projects === ALL_PROJECTS ? 'All projects' : projects}.</dd>
      <dt>Exceptions</dt>
      <dd>{exceptionCount === 0 ? 'None: everything it finds counts.' : `${exceptionCount.toLocaleString('en-US')}: what fits one is skipped.`}</dd>
      {#if rule.linkedAlert}
        <dt>Alert rule</dt>
        <dd>
          It also has one of its own, <a class="underline underline-offset-2" href="/dashboard/alerts">{rule.linkedAlert.name}</a>.
          {#if rule.linkedAlert.pausedByState}
            It is paused because this rule is not in Production, and resumes when the rule comes back.
          {:else if rule.linkedAlert.enabled}
            It is on.
          {:else}
            It is turned off.
          {/if}
        </dd>
      {/if}
      {#if override?.notes}
        <dt>Notes</dt>
        <dd class="whitespace-pre-wrap">{override.notes}</dd>
      {/if}
    </dl>
    <RuleExceptionsPanel
      {organizationId}
      {ruleId}
      ruleTitle={rule.title}
      {canManage}
      version={exceptionsVersion}
      expected={rule.exceptionCount ?? 0}
      bind:count={exceptions}
    />
    {#if override}
      <p class="text-muted-foreground">Changed here <Timestamp value={override.updatedAt} relative />. A sync keeps it.</p>
    {/if}
  </div>
</ListPanel>
