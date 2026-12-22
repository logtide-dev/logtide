<script lang="ts">
  import { untrack } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import type { DetectionEvent, SigmaRuleDetail, SigmaRuleState } from '@logtide/shared';
  import { currentOrganization } from '$lib/stores/organization';
  import { sigmaAPI, SigmaApiError, type SigmaRule } from '$lib/api/sigma';
  import { toastStore } from '$lib/stores/toast';
  import { layoutStore } from '$lib/stores/layout';
  import RefreshControl from '$lib/components/app/RefreshControl.svelte';
  import { createAutoRefresh } from '$lib/utils/auto-refresh.svelte';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import { Button } from '$lib/components/ui/button';
  import RuleStateField from '$lib/components/siem/rules/RuleStateField.svelte';
  import Spinner from '$lib/components/Spinner.svelte';
  import MitreTacticBadge from '$lib/components/siem/shared/MitreTacticBadge.svelte';
  import MitreTechniqueBadge from '$lib/components/siem/shared/MitreTechniqueBadge.svelte';
  import RuleYamlPanel from '$lib/components/siem/rules/RuleYamlPanel.svelte';
  import RuleTryPanel from '$lib/components/siem/rules/RuleTryPanel.svelte';
  import RuleTestSection from '$lib/components/siem/rules/RuleTestSection.svelte';
  import RuleVersionsPanel from '$lib/components/siem/rules/RuleVersionsPanel.svelte';
  import PromoteRulesDialog from '$lib/components/siem/rules/PromoteRulesDialog.svelte';
  import RuleTuningPanel from '$lib/components/siem/rules/RuleTuningPanel.svelte';
  import ReadinessDetails from '$lib/components/siem/rules/ReadinessDetails.svelte';
  import UnsupportedNotice from '$lib/components/siem/rules/UnsupportedNotice.svelte';
  import { cannotMatchNow, cannotRun, ignoresCount, IGNORES_COUNT_TEXT } from '$lib/components/siem/rules/readiness';
  import { formatDateTime } from '$lib/utils/datetime';
  import RuleExceptionsPanel from '$lib/components/siem/rules/RuleExceptionsPanel.svelte';
  import RuleNoticeField from '$lib/components/siem/rules/RuleNoticeField.svelte';
  import WillNotify from '$lib/components/notification-channels/WillNotify.svelte';
  import EditSigmaChannelsDialog from '$lib/components/EditSigmaChannelsDialog.svelte';
  import WebhookAddressNotice from '$lib/components/siem/rules/WebhookAddressNotice.svelte';
  import { notificationChannelsAPI } from '$lib/api/notification-channels';
  import RuleMatchesTable from '$lib/components/siem/rules/RuleMatchesTable.svelte';
  import { sourceLabel } from '$lib/components/siem/rules/rule-source';
  import { extractReferences } from '$lib/components/siem/rules/yaml-references';
  import { referenceLabel } from '$lib/components/siem/shared/reference-label';

  const MATCH_PAGE_SIZE = 20;

  // Rule changes are for owners and admins; members read the rule.
  const canManage = $derived(
    $currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin'
  );

  let rule = $state<SigmaRuleDetail | null>(null);
  let loading = $state(false);
  let notFound = $state(false);
  let error = $state('');

  let matches = $state<DetectionEvent[]>([]);
  let matchesTotal = $state(0);
  let matchesLoading = $state(false);
  let matchesError = $state('');
  /** What somebody chose to see; until then, the kind the rule is making. */
  let matchKind = $state<boolean | null>(null);

  let yamlEditing = $state(false);
  let draftYaml = $state<string | null>(null);
  let toggling = $state(false);
  let showDelete = $state(false);
  let showChannels = $state(false);
  let showPromote = $state(false);
  let tryPanel = $state<ReturnType<typeof RuleTryPanel> | null>(null);
  let exceptionsVersion = $state(0);
  let channelIds = $state<string[]>([]);

  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');

  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  const ruleId = $derived(page.params.id ?? '');
  const synced = $derived(rule?.source === 'sigmahq' || rule?.source === 'pack');
  const quiet = $derived(!!rule?.quietUntil && new Date(rule.quietUntil).getTime() > Date.now());
  const references = $derived(rule ? extractReferences(rule.yaml) : []);

  let loadSequence = 0;

  // A tick (quiet) shows no loading state and keeps the page when the answer fails.
  async function loadRule(id: string, orgId: string, keepCurrent = false, quiet = false) {
    if (quiet && loading) return;
    const current = ++loadSequence;
    if (!quiet) {
      loading = true;
      error = '';
      notFound = false;
    }
    if (!keepCurrent) {
      // Navigating between rules must never show the previous rule's data.
      rule = null;
      matches = [];
      matchesTotal = 0;
      matchKind = null;
      yamlEditing = false;
    }
    try {
      const res = await sigmaAPI.getRuleDetail(id, orgId);
      if (current !== loadSequence) return;
      rule = res.rule;
      error = '';
      notFound = false;
    } catch (e) {
      if (current !== loadSequence || quiet) return;
      if (e instanceof SigmaApiError && e.status === 404) notFound = true;
      else error = e instanceof Error ? e.message : 'Failed to load rule';
    } finally {
      if (current === loadSequence) loading = false;
    }
  }

  let matchSequence = 0;

  // Offset of the matches page on screen: a reload asks for that page again.
  let matchOffset = 0;

  async function loadMatches(id: string, orgId: string, offset = 0, quiet = false) {
    if (quiet && matchesLoading) return;
    const current = ++matchSequence;
    matchOffset = offset;
    if (!quiet) matchesLoading = true;
    const test = showTest;
    try {
      const res = await sigmaAPI.getMatches(id, orgId, {
        limit: MATCH_PAGE_SIZE,
        offset,
        days: 7,
        ...(test ? { test } : {}),
      });
      if (current !== matchSequence) return;
      matches = res.matches;
      matchesTotal = res.total;
      matchesError = '';
    } catch (e) {
      if (current !== matchSequence || quiet) return;
      matches = [];
      matchesTotal = 0;
      matchesError = e instanceof Error ? e.message : 'Failed to load matches';
    } finally {
      if (current === matchSequence) matchesLoading = false;
    }
  }

  async function loadChannels(id: string) {
    try {
      const channels = await notificationChannelsAPI.getSigmaRuleChannels(id);
      if (rule?.id === id) channelIds = channels.map((c) => c.id);
    } catch {
      channelIds = [];
    }
  }

  // Primitives: a reload replaces the rule object, and the panels must not start over for that.
  const loadedRuleId = $derived(rule?.id);
  const loadedRuleOrgId = $derived(rule?.organizationId);

  $effect(() => {
    const rid = loadedRuleId;
    if (!browser || !rid) return;
    channelIds = [];
    loadChannels(rid);
  });

  $effect(() => {
    const id = ruleId;
    const org = $currentOrganization;
    if (!browser || !org || !id) return;
    loadRule(id, org.id);
  });

  const showTest = $derived(matchKind ?? rule?.state === 'test');

  // The matches wait for the rule: which kind to ask depends on its state.
  $effect(() => {
    const rid = loadedRuleId;
    const org = loadedRuleOrgId;
    showTest;
    if (!browser || !rid || !org) return;
    untrack(() => loadMatches(rid, org));
  });

  // Reloads the rule in place and its recent matches.
  const autoRefresh = createAutoRefresh({
    key: 'security-rule-detail',
    onRefresh: async (reason) => {
      const org = $currentOrganization;
      if (!org || !rule) return;
      const quiet = reason === 'auto';
      await Promise.all([
        loadRule(rule.id, org.id, true, quiet),
        loadMatches(rule.id, org.id, matchOffset, quiet),
      ]);
    },
    disabled: () => !rule || yamlEditing,
  });

  /** The state the rule had when the dialog opened. */
  let stateBefore = $state<SigmaRuleState>('test');

  // Out of test only after its figures were on screen, and into production
  // without a warning only when the rule can find something.
  function chooseState(state: SigmaRuleState) {
    if (!rule || state !== 'production' || (rule.state !== 'test' && !cannotMatchNow(rule))) return moveTo(state);
    stateBefore = rule.state;
    // The field already shows the choice; say so, or cancelling could not put it back.
    rule = { ...rule, state };
    showPromote = true;
  }

  function putBack() {
    if (rule) rule = { ...rule, state: stateBefore };
  }

  async function promote() {
    putBack();
    await moveTo('production');
    // The state tells whether it went through; a refusal was already shown.
    if (rule?.state !== 'production') throw new Error('The rule was not moved');
  }

  async function moveTo(state: SigmaRuleState) {
    const org = $currentOrganization;
    if (!org || !rule) return;
    const { state: previous, enabled } = rule;
    rule = { ...rule, state, enabled: state === 'production' };
    toggling = true;
    try {
      await sigmaAPI.updateRule(rule.id, { organizationId: org.id, state });
      // The state pauses or resumes the linked alert.
      if (rule.linkedAlert) loadRule(rule.id, org.id, true, true);
    } catch (e) {
      if (rule) rule = { ...rule, state: previous, enabled };
      toastStore.error(e instanceof Error ? e.message : 'Failed to update rule');
    } finally {
      toggling = false;
    }
  }

  async function deleteRule() {
    const org = $currentOrganization;
    if (!org || !rule) return;
    try {
      await sigmaAPI.deleteRule(rule.id, org.id, true);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Failed to delete rule');
      throw e;
    }
    toastStore.success('Rule deleted');
    goto('/dashboard/security/rules');
  }

  function openYamlEditor() {
    yamlEditing = true;
    document.getElementById('rule-yaml')?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
  }

  function restored(next: SigmaRuleDetail) {
    rule = next;
    yamlEditing = false;
  }

  function cooldownSaved(cooldownSeconds: number | null) {
    if (rule) rule = { ...rule, notices: { ...rule.notices, cooldownSeconds } };
  }

  function reloadAfterSave() {
    const org = $currentOrganization;
    if (org && rule) loadRule(rule.id, org.id, true);
  }
</script>

<svelte:head>
  <title>{rule ? `${rule.title} - Detection rules` : 'Detection rule'} - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  {#if notFound}
    <EmptyState
      variant="no-results"
      title="Rule not found"
      description="This rule may have been deleted, or it belongs to another organization."
    >
      {#snippet actions()}
        <Button variant="outline" href="/dashboard/security/rules">Back to detection rules</Button>
      {/snippet}
    </EmptyState>
  {:else if error}
    <EmptyState variant="error" title="Could not load the rule" description={error}>
      {#snippet actions()}
        <Button
          variant="outline"
          onclick={() => $currentOrganization && loadRule(ruleId, $currentOrganization.id)}
        >
          Retry
        </Button>
      {/snippet}
    </EmptyState>
  {:else if !rule}
    <div class="flex items-center justify-center py-16" aria-busy={loading}>
      <Spinner />
      <span class="ml-3 text-muted-foreground">Loading rule</span>
    </div>
  {:else}
    <SecurityHeader
      section="rules"
      title={rule.title}
      breadcrumbs={[
        { label: 'Rules', href: '/dashboard/security/rules' },
        { label: rule.title },
      ]}
      more={canManage ? [{ label: 'Delete rule', icon: Trash2, destructive: true, onSelect: () => (showDelete = true) }] : []}
    >
      {#snippet meta()}
        <SeverityBadge kind="severity" value={rule!.level} />
        <span class="text-sm text-muted-foreground">{sourceLabel(rule!)}</span>
        {#if rule!.status}
          <span class="text-sm text-muted-foreground">{rule!.status}</span>
        {/if}
        <RuleStateField rule={rule!} disabled={toggling || !canManage} onChange={chooseState} />
      {/snippet}
      {#snippet scope()}<RefreshControl refresh={autoRefresh} busy={loading || matchesLoading} />{/snippet}
      {#snippet primary()}
        {#if canManage && rule!.editable}
          <Button size="sm" variant="outline" class="max-md:h-11" onclick={openYamlEditor}>Edit YAML</Button>
        {/if}
      {/snippet}
    </SecurityHeader>

    <div class="space-y-10">
      {#if quiet}
        <p role="status" class="rounded-md border border-border bg-muted/50 px-3 py-2 text-sm">
          Quiet until {formatDateTime(rule.quietUntil!)}. Matches are recorded, but open no incident and notify nobody.
          An update changed the way this rule is read, so you get time to look at what it finds.
        </p>
      {/if}

      {#if rule.evaluationErrors > 0}
        <p role="status" class="rounded-md border border-warning/50 bg-warning/10 px-3 py-2 text-sm">
          This rule could not be evaluated on {rule.evaluationErrors.toLocaleString('en-US')}
          {rule.evaluationErrors === 1 ? 'log' : 'logs'} since it was last changed, so it may have missed detections.
          {rule.lastEvaluationError}
          {#if rule.lastEvaluationErrorAt}(last on {formatDateTime(rule.lastEvaluationErrorAt)}){/if}
        </p>
      {/if}

      {#if ignoresCount(rule)}
        <section aria-labelledby="rule-count" class="space-y-1 rounded-md border border-warning/50 bg-warning/10 px-3 py-2 text-sm">
          <h2 id="rule-count" class="font-semibold">Ignores the count</h2>
          <p>{IGNORES_COUNT_TEXT.what}</p>
          <p><span class="font-medium">What you can do:</span> {IGNORES_COUNT_TEXT.fix}</p>
        </section>
      {/if}

      {#if cannotRun(rule)}
        <UnsupportedNotice
          problems={rule.supportProblems}
          list={false}
          consequence="It cannot be moved to Test or Production. The reasons are under Can it match your logs."
        />
      {/if}

      {#if rule.sourceRemovedAt}
        <p role="status" class="rounded-md border border-warning/50 bg-warning/10 px-3 py-2 text-sm">
          The source of this rule no longer has it, since {formatDateTime(rule.sourceRemovedAt)}. It is kept here,
          with its history, and was turned off.
        </p>
      {/if}

      {#if rule.state === 'test' || (showPromote && stateBefore === 'test')}
        <section aria-labelledby="rule-test" class="space-y-3">
          <h2 id="rule-test" class="text-lg font-semibold">What it did in test</h2>
          <div class="max-w-3xl">
            <RuleTestSection
              organizationId={loadedRuleOrgId!}
              ruleId={loadedRuleId!}
              {canManage}
              version={rule}
              onPromote={() => chooseState('production')}
            />
          </div>
        </section>
      {/if}

      <section aria-labelledby="rule-readiness" class="space-y-3">
        <h2 id="rule-readiness" class="text-lg font-semibold">Can it match your logs</h2>
        <div class="max-w-3xl">
          <ReadinessDetails {rule} />
        </div>
      </section>

      <section aria-labelledby="rule-overview" class="space-y-4">
        <h2 id="rule-overview" class="text-lg font-semibold">Overview</h2>
        {#if rule.description}
          <p class="max-w-3xl text-sm">{rule.description}</p>
        {/if}
        <dl class="grid grid-cols-1 gap-x-8 gap-y-3 text-sm sm:grid-cols-2 lg:grid-cols-4">
          <div>
            <dt class="text-muted-foreground">Author</dt>
            <dd class="break-words">{rule.attribution?.author ?? rule.author ?? 'Unknown'}</dd>
          </div>
          {#if rule.attribution?.sourceUrl}
            <div>
              <dt class="text-muted-foreground">Source</dt>
              <dd>
                <a href={rule.attribution.sourceUrl} target="_blank" rel="noopener noreferrer" class="underline underline-offset-2 hover:text-foreground">
                  Original rule on SigmaHQ
                </a>
              </dd>
            </div>
          {/if}
          {#if rule.attribution?.license}
            <div>
              <dt class="text-muted-foreground">Licence</dt>
              <dd class="break-words">
                {#if rule.attribution.license.url}
                  <a href={rule.attribution.license.url} target="_blank" rel="noopener noreferrer" class="underline underline-offset-2 hover:text-foreground">
                    {rule.attribution.license.name}
                  </a>
                {:else}
                  {rule.attribution.license.name}
                {/if}
              </dd>
            </div>
          {/if}
          <div>
            <dt class="text-muted-foreground">Date</dt>
            <dd>{rule.date ?? 'Unknown'}</dd>
          </div>
          <div>
            <dt class="text-muted-foreground">Hits (7d)</dt>
            <dd class="tabular-nums">{rule.hits7d.toLocaleString('en-US')}</dd>
          </div>
          <div>
            <dt class="text-muted-foreground">Last fired</dt>
            <dd>
              {#if rule.lastFiredAt}
                <Timestamp value={rule.lastFiredAt} precision="second" />
              {:else}
                Never
              {/if}
            </dd>
          </div>
        </dl>
        {#if (rule.mitreTactics?.length ?? 0) > 0 || (rule.mitreTechniques?.length ?? 0) > 0}
          <div class="flex flex-wrap items-center gap-2">
            {#each rule.mitreTactics ?? [] as tactic (tactic)}
              <MitreTacticBadge {tactic} />
            {/each}
            {#each rule.mitreTechniques ?? [] as technique (technique)}
              <MitreTechniqueBadge {technique} compact />
            {/each}
          </div>
        {/if}
        {#if references.length > 0}
          <div>
            <h3 class="mb-1 text-sm text-muted-foreground">References</h3>
            <ul class="space-y-1 text-sm">
              {#each references as url (url)}
                <li>
                  <a
                    href={url}
                    target="_blank"
                    rel="noopener noreferrer"
                    class="underline underline-offset-2 hover:text-foreground"
                  >
                    {referenceLabel(url)}
                  </a>
                </li>
              {/each}
            </ul>
          </div>
        {/if}
      </section>

      {#if synced}
        <section aria-labelledby="rule-tuning" class="space-y-3">
          <h2 id="rule-tuning" class="text-lg font-semibold">Your changes</h2>
          <RuleTuningPanel
            {rule}
            organizationId={loadedRuleOrgId!}
            {canManage}
            onChanged={(next) => (rule = next)}
          />
        </section>
      {/if}

      <section id="rule-yaml" aria-labelledby="rule-yaml-title" class="space-y-3">
        <h2 id="rule-yaml-title" class="text-lg font-semibold">YAML</h2>
        <RuleYamlPanel
          yaml={rule.yaml}
          reconstructed={rule.yamlReconstructed}
          editable={rule.editable && canManage}
          state={rule.state}
          countIgnored={ignoresCount(rule)}
          organizationId={loadedRuleOrgId!}
          ruleId={loadedRuleId!}
          bind:editing={yamlEditing}
          bind:draft={draftYaml}
          onSaved={reloadAfterSave}
        />
      </section>

      <section aria-labelledby="rule-matches" class="space-y-3">
        <h2 id="rule-matches" class="text-lg font-semibold">Recent matches</h2>
        <label class="flex items-center gap-2 text-sm max-md:min-h-11">
          <input
            type="checkbox"
            checked={showTest}
            onchange={(e) => (matchKind = e.currentTarget.checked)}
          />
          Show the matches made in test
        </label>
        {#if showTest}
          <p class="text-sm text-muted-foreground">
            Made while the rule was in test: they opened no incident, notified nobody and count nowhere.
          </p>
        {/if}
        {#if matchesError}
          <p role="alert" class="text-sm text-destructive-text">
            {matchesError}
            <button
              type="button"
              class="underline underline-offset-2"
              onclick={() => loadMatches(loadedRuleId!, loadedRuleOrgId!)}
            >
              Retry
            </button>
          </p>
        {:else}
          <!-- Another kind starts from the first page. -->
          {#key showTest}
            <RuleMatchesTable
              {matches}
              total={matchesTotal}
              loading={matchesLoading}
              pageSize={MATCH_PAGE_SIZE}
              onPage={(offset) => $currentOrganization && loadMatches(rule!.id, $currentOrganization.id, offset)}
              onSample={canManage ? (m, shouldMatch) => tryPanel?.saveSample(m.logId, m.projectId!, shouldMatch) : undefined}
            />
          {/key}
        {/if}
      </section>

      <section aria-labelledby="rule-preview" class="space-y-3">
        <h2 id="rule-preview" class="text-lg font-semibold">Try the rule</h2>
        <RuleTryPanel
          bind:this={tryPanel}
          organizationId={loadedRuleOrgId!}
          ruleId={loadedRuleId!}
          ruleTitle={rule.title}
          {canManage}
          {draftYaml}
          version={String(rule.updatedAt)}
          onExceptionAdded={() => exceptionsVersion++}
        />
      </section>

      <section aria-labelledby="rule-exceptions" class="space-y-3">
        <h2 id="rule-exceptions" class="text-lg font-semibold">Exceptions</h2>
        <RuleExceptionsPanel
          organizationId={loadedRuleOrgId!}
          ruleId={loadedRuleId!}
          ruleTitle={rule.title}
          {canManage}
          version={exceptionsVersion}
        />
      </section>

      <section aria-labelledby="rule-versions" class="space-y-3">
        <h2 id="rule-versions" class="text-lg font-semibold">Versions</h2>
        <RuleVersionsPanel
          organizationId={loadedRuleOrgId!}
          ruleId={loadedRuleId!}
          {canManage}
          editable={rule.editable}
          source={rule.source}
          version={String(rule.updatedAt)}
          onRestored={restored}
        />
      </section>

      <section aria-labelledby="rule-destinations" class="space-y-3">
        <h2 id="rule-destinations" class="text-lg font-semibold">Destinations</h2>
        {#if rule.linkedAlert}
          <p class="text-sm">
            This rule also has an alert rule of its own, <a
              class="underline underline-offset-2"
              href="/dashboard/alerts">{rule.linkedAlert.name}</a
            >.
            {#if rule.linkedAlert.pausedByState}
              It is paused because this rule is not in Production, and resumes when the rule comes back.
            {:else if rule.linkedAlert.enabled}
              It is on.
            {:else}
              It is turned off.
            {/if}
          </p>
        {/if}
        {#if rule.webhookUrl}
          <WebhookAddressNotice
            {rule}
            {canManage}
            onConverted={(next) => {
              rule = next;
              loadChannels(next.id);
            }}
          />
        {/if}
        <WillNotify eventType="sigma" projectId={rule.projectId} channelIds={rule.override?.channelIds ?? channelIds} />
        {#if canManage && !rule.override?.channelIds}
          <Button variant="outline" onclick={() => (showChannels = true)}>Edit destinations</Button>
        {/if}
        <!-- Missing while a server of the version before is still answering. -->
        {#if rule.notices}
          <RuleNoticeField ruleId={rule.id} organizationId={loadedRuleOrgId!} notices={rule.notices} {canManage} onSaved={cooldownSaved} />
        {/if}
      </section>
    </div>
  {/if}
</div>

{#if rule}
  <EditSigmaChannelsDialog
    bind:open={showChannels}
    rule={rule as unknown as SigmaRule}
    onSuccess={() => rule && loadChannels(rule.id)}
  />
{/if}

{#if rule && canManage}
  <PromoteRulesDialog
    bind:open={showPromote}
    organizationId={rule.organizationId}
    ids={stateBefore === 'test' ? [rule.id] : []}
    others={stateBefore === 'test' ? 0 : 1}
    cannotMatch={cannotMatchNow(rule) ? 1 : 0}
    cannotMatchReason={cannotMatchNow(rule)}
    onConfirm={promote}
    onCancel={putBack}
  />
{/if}

<ConfirmDialog
  bind:open={showDelete}
  title="Delete rule"
  description={rule
    ? `Delete "${rule.title}"? Its exceptions and the linked alert rule are removed too. This cannot be undone.`
    : ''}
  confirmLabel="Delete rule"
  onConfirm={deleteRule}
/>
