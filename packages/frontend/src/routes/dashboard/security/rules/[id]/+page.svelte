<script lang="ts">
  import { untrack } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import type { DetectionEvent, SigmaRuleDetail, SigmaRuleSource, SigmaRuleState } from '@logtide/shared';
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
  import LinkTabs from '$lib/components/app/LinkTabs.svelte';
  import type { MoreAction } from '$lib/components/app/more-actions';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import Copy from '@lucide/svelte/icons/copy';
  import Pencil from '@lucide/svelte/icons/pencil';
  import { Button } from '$lib/components/ui/button';
  import RuleStateField from '$lib/components/siem/rules/RuleStateField.svelte';
  import RuleStatus from '$lib/components/siem/rules/RuleStatus.svelte';
  import RuleSummary from '$lib/components/siem/rules/RuleSummary.svelte';
  import RuleDefinition from '$lib/components/siem/rules/RuleDefinition.svelte';
  import RuleDetections from '$lib/components/siem/rules/RuleDetections.svelte';
  import AddExceptionDialog from '$lib/components/siem/shared/AddExceptionDialog.svelte';
  import RuleYamlPanel from '$lib/components/siem/rules/RuleYamlPanel.svelte';
  import RuleTryPanel from '$lib/components/siem/rules/RuleTryPanel.svelte';
  import RuleTestSection from '$lib/components/siem/rules/RuleTestSection.svelte';
  import RuleVersionsPanel from '$lib/components/siem/rules/RuleVersionsPanel.svelte';
  import PromoteRulesDialog from '$lib/components/siem/rules/PromoteRulesDialog.svelte';
  import RuleTuningPanel from '$lib/components/siem/rules/RuleTuningPanel.svelte';
  import UnsupportedNotice from '$lib/components/siem/rules/UnsupportedNotice.svelte';
  import { cannotMatchNow, cannotRun, ignoresCount, IGNORES_COUNT_TEXT } from '$lib/components/siem/rules/readiness';
  import { formatDateTime } from '$lib/utils/datetime';
  import RuleExceptionsPanel from '$lib/components/siem/rules/RuleExceptionsPanel.svelte';
  import RuleNoticeField from '$lib/components/siem/rules/RuleNoticeField.svelte';
  import WillNotify from '$lib/components/notification-channels/WillNotify.svelte';
  import EditSigmaChannelsDialog from '$lib/components/EditSigmaChannelsDialog.svelte';
  import WebhookAddressNotice from '$lib/components/siem/rules/WebhookAddressNotice.svelte';
  import { notificationChannelsAPI } from '$lib/api/notification-channels';
  import { duplicateRule, saveSample } from '$lib/components/siem/rules/rule-actions';
  import { MOVE_LABEL, RULE_STATE_OPTIONS, statesFor } from '$lib/components/siem/rules/rule-states';
  import { extractReferences } from '$lib/components/siem/rules/yaml-references';
  import { referenceLabel } from '$lib/components/siem/shared/reference-label';

  const TABS = [
    { id: 'detections', label: 'Detections' },
    { id: 'definition', label: 'Definition' },
    { id: 'tuning', label: 'Tuning' },
    { id: 'history', label: 'History' },
  ] as const;
  type TabId = (typeof TABS)[number]['id'];

  /** Why the text of a rule cannot be changed here. */
  const NOT_EDITABLE: Partial<Record<SigmaRuleSource, string>> = {
    sigmahq: 'This rule comes from SigmaHQ, so its text cannot be changed here: the next synchronization would write over it.',
    pack: 'This rule comes from a detection pack, so its text cannot be changed here: the pack would write over it.',
    repository: 'This rule comes from a repository. Change its text there, and it arrives here with the next synchronization.',
  };

  // Rule changes are for owners and admins; members read the rule.
  const canManage = $derived(
    $currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin'
  );

  let rule = $state<SigmaRuleDetail | null>(null);
  let loading = $state(false);
  let notFound = $state(false);
  let error = $state('');

  let yamlEditing = $state(false);
  let draftYaml = $state<string | null>(null);
  let toggling = $state(false);
  let showDelete = $state(false);
  let showChannels = $state(false);
  let showPromote = $state(false);
  let showYaml = $state(false);
  let excepting = $state(false);
  let detections = $state<ReturnType<typeof RuleDetections> | null>(null);
  let detectionsBusy = $state(false);
  let samplesAdded = $state(0);
  let exceptionsVersion = $state(0);
  let channelIds = $state<string[]>([]);

  const CARD = 'min-w-0 space-y-4 rounded-lg border bg-card p-4';
  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');

  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  const ruleId = $derived(page.params.id ?? '');
  const synced = $derived(rule?.source === 'sigmahq' || rule?.source === 'pack');
  const quiet = $derived(!!rule?.quietUntil && new Date(rule.quietUntil).getTime() > Date.now());
  const references = $derived(rule ? extractReferences(rule.yaml) : []);

  const tab = $derived.by<TabId>(() => {
    const asked = page.url.searchParams.get('tab');
    return TABS.find((t) => t.id === asked)?.id ?? 'detections';
  });
  function tabHref(id: TabId): string {
    const next = new URL(page.url.href);
    if (id === 'detections') next.searchParams.delete('tab');
    else next.searchParams.set('tab', id);
    return `${next.pathname}${next.search}`;
  }
  /** A tab is read when it is first opened, and then kept: nothing typed in it is lost by looking at another. */
  let opened = $state<TabId[]>([]);
  $effect.pre(() => {
    const id = tab;
    untrack(() => {
      if (!opened.includes(id)) opened = [...opened, id];
    });
  });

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
      yamlEditing = false;
      showYaml = false;
      opened = [tab];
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
    untrack(() => loadRule(id, org.id));
  });

  // Reloads the rule in place and its recent detections.
  const autoRefresh = createAutoRefresh({
    key: 'security-rule-detail',
    onRefresh: async (reason) => {
      const org = $currentOrganization;
      if (!org || !rule) return;
      const quiet = reason === 'auto';
      await Promise.all([
        loadRule(rule.id, org.id, true, quiet),
        detections?.reload(quiet),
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

  /** The rule as it is, also while the dialog asks and the field already shows the answer. */
  const settled = $derived(rule && showPromote ? { ...rule, state: stateBefore } : rule);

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
    showYaml = true;
    yamlEditing = true;
    void goto(tabHref('definition'), { keepFocus: true, noScroll: true });
  }

  function restored(next: SigmaRuleDetail) {
    rule = next;
    yamlEditing = false;
  }

  function cooldownSaved(cooldownSeconds: number | null) {
    if (rule) rule = { ...rule, notices: { ...rule.notices, cooldownSeconds } };
  }

  async function keepSample(d: DetectionEvent, shouldMatch: boolean) {
    if (!rule || !d.projectId) return;
    if (await saveSample(rule.id, rule.organizationId, { logId: d.logId, projectId: d.projectId }, shouldMatch)) samplesAdded++;
  }

  const EDIT: MoreAction = { label: 'Edit YAML', icon: Pencil, onSelect: openYamlEditor };
  const COPY: MoreAction = {
    label: 'Duplicate as custom',
    icon: Copy,
    onSelect: () => rule && void duplicateRule(rule.id, rule.organizationId),
  };
  const move = (state: SigmaRuleState): MoreAction => ({
    label: MOVE_LABEL[state],
    disabled: toggling,
    onSelect: () => void chooseState(state),
  });

  /** The next step of the rule. One that runs is tuned, one that cannot run is changed. */
  const primaryAction = $derived.by<MoreAction | null>(() => {
    if (!settled || !canManage) return null;
    if (settled.state === 'test') return move('production');
    if (settled.state === 'production') return { label: 'Add exception', onSelect: () => (excepting = true) };
    if (!cannotRun(settled)) return move('test');
    return settled.editable ? EDIT : COPY;
  });
  const moreActions = $derived.by<MoreAction[]>(() => {
    const r = settled;
    if (!r || !canManage) return [];
    const all: MoreAction[] = [
      r.editable ? EDIT : COPY,
      ...statesFor(r).filter((s) => s.value !== r.state).map((s) => move(s.value)),
      ...(r.override?.channelIds ? [] : [{ label: 'Edit destinations', onSelect: () => (showChannels = true) }]),
      { label: 'Delete rule', icon: Trash2, destructive: true, onSelect: () => (showDelete = true) },
    ];
    return all.filter((a) => a.label !== primaryAction?.label);
  });

  function reloadAfterSave() {
    const org = $currentOrganization;
    if (org && rule) loadRule(rule.id, org.id, true);
  }
</script>

{#snippet heading(id: string, text: string)}<h2 {id} class="text-base font-semibold">{text}</h2>{/snippet}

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
    <!-- The shape of the page, so nothing jumps when the rule comes. -->
    <SecurityHeader
      section="rules"
      title="Rule"
      description="Loading the rule"
      breadcrumbs={[{ label: 'Rules', href: '/dashboard/security/rules' }, { label: 'Rule' }]}
    />
    <div class="space-y-6" role="status" aria-label="Loading rule">
      <div class="h-60 animate-pulse rounded-lg border bg-muted/40"></div>
      <div class="h-10 w-96 max-w-full animate-pulse rounded-md bg-muted/40"></div>
      <div class="h-64 animate-pulse rounded-lg border bg-muted/40"></div>
    </div>
  {:else}
    <SecurityHeader
      section="rules"
      title={rule.title}
      breadcrumbs={[
        { label: 'Rules', href: '/dashboard/security/rules' },
        { label: rule.title },
      ]}
      more={moreActions}
    >
      {#snippet meta()}
        <SeverityBadge kind="severity" value={rule!.level} />
        <RuleStatus rule={settled!} />
      {/snippet}
      {#snippet scope()}<RefreshControl refresh={autoRefresh} busy={loading || detectionsBusy} />{/snippet}
      {#snippet primary()}
        {#if primaryAction}
          <Button size="sm" class="h-9 max-md:h-11 max-md:flex-1" disabled={primaryAction.disabled} onclick={primaryAction.onSelect}>
            {primaryAction.label}
          </Button>
        {/if}
      {/snippet}
    </SecurityHeader>

    <div class="mb-4 space-y-3 empty:hidden">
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
          consequence="It cannot be moved to Test or Production. The reasons are below, next to Can it match."
        />
      {/if}

      {#if rule.sourceRemovedAt}
        <p role="status" class="rounded-md border border-warning/50 bg-warning/10 px-3 py-2 text-sm">
          The source of this rule no longer has it, since {formatDateTime(rule.sourceRemovedAt)}. It is kept here,
          with its history, and was turned off.
        </p>
      {/if}

    </div>

    <RuleSummary rule={settled!} />

    <div data-sveltekit-noscroll data-sveltekit-keepfocus data-sveltekit-replacestate>
      <LinkTabs label="About this rule" tabs={TABS.map((t) => ({ ...t, href: tabHref(t.id) }))} active={tab} class="mb-4" />
    </div>

    {#if opened.includes('detections')}
      <div hidden={tab !== 'detections'} class="space-y-6">
        {#if settled!.state === 'test'}
          <section aria-labelledby="rule-test" class={CARD}>
            {@render heading('rule-test', 'What it did in test')}
            <RuleTestSection
              organizationId={loadedRuleOrgId!}
              ruleId={loadedRuleId!}
              canManage={false}
              version={rule}
              onPromote={() => chooseState('production')}
            />
          </section>
        {/if}
        <RuleDetections
          bind:this={detections}
          bind:busy={detectionsBusy}
          organizationId={loadedRuleOrgId!}
          ruleId={loadedRuleId!}
          {canManage}
          inTest={settled!.state === 'test'}
          onSample={canManage ? keepSample : undefined}
        />
      </div>
    {/if}

    {#if opened.includes('definition')}
      <div hidden={tab !== 'definition'} class="space-y-6">
        <section aria-labelledby="rule-looks" class={CARD}>
          {@render heading('rule-looks', 'What it looks for')}
          <RuleDefinition detection={rule.detection} />
          {#if !rule.editable && canManage}
            <p class="text-sm text-muted-foreground">
              {NOT_EDITABLE[rule.source] ?? 'The text of this rule cannot be changed here.'} To change what it looks for,
              make a custom copy.
            </p>
          {/if}
          <div class="flex flex-wrap gap-2">
            <Button
              variant="outline"
              class="max-md:h-11"
              aria-expanded={showYaml}
              aria-controls="rule-yaml"
              disabled={yamlEditing}
              onclick={() => (showYaml = !showYaml)}
            >
              {showYaml ? 'Hide YAML' : 'Show YAML'}
            </Button>
            {#if !rule.editable && canManage}
              <Button variant="outline" class="max-md:h-11" onclick={COPY.onSelect}>{COPY.label}</Button>
            {/if}
          </div>
          <div id="rule-yaml" hidden={!showYaml}>
            {#if showYaml}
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
            {/if}
          </div>
          <dl class="flex flex-wrap gap-x-8 gap-y-2 border-t pt-4 text-sm">
            <div>
              <dt class="text-muted-foreground">Date</dt>
              <dd>{rule.date ?? 'Unknown'}</dd>
            </div>
            {#if rule.status}
              <div>
                <dt class="text-muted-foreground">Maturity, says its author</dt>
                <dd>{rule.status}</dd>
              </div>
            {/if}
            {#if references.length > 0}
              <div class="min-w-0">
                <dt class="text-muted-foreground">References</dt>
                <dd class="flex flex-wrap gap-x-4 gap-y-1">
                  {#each references as url (url)}
                    <a href={url} target="_blank" rel="noopener noreferrer" class="break-all underline underline-offset-2 hover:text-foreground">
                      {referenceLabel(url)}
                    </a>
                  {/each}
                </dd>
              </div>
            {/if}
          </dl>
        </section>

        <section aria-labelledby="rule-preview" class={CARD}>
          {@render heading('rule-preview', 'Try the rule')}
          <RuleTryPanel
            organizationId={loadedRuleOrgId!}
            ruleId={loadedRuleId!}
            ruleTitle={rule.title}
            {canManage}
            {draftYaml}
            version="{rule.updatedAt}:{samplesAdded}"
            onExceptionAdded={() => exceptionsVersion++}
          />
        </section>
      </div>
    {/if}

    {#if opened.includes('tuning')}
      <div hidden={tab !== 'tuning'} class="space-y-6">
        <section aria-labelledby="rule-state" class={CARD}>
          {@render heading('rule-state', 'State')}
          <div class="flex flex-wrap items-center gap-3 text-sm">
            <RuleStateField {rule} disabled={toggling || !canManage} onChange={chooseState} />
            <p class="text-muted-foreground">{RULE_STATE_OPTIONS.find((o) => o.value === rule!.state)?.hint}.</p>
          </div>
          {#if !canManage}<p class="text-sm text-muted-foreground">Only owners and admins can change a rule.</p>{/if}
        </section>

        <section aria-labelledby="rule-tuning" class={CARD}>
          {@render heading('rule-tuning', synced ? 'Your changes' : 'Severity')}
          {#if synced}
            <RuleTuningPanel {rule} organizationId={loadedRuleOrgId!} {canManage} onChanged={(next) => (rule = next)} />
          {:else}
            <div class="flex flex-wrap items-center gap-3 text-sm">
              <SeverityBadge kind="severity" value={rule.level} />
              <p class="text-muted-foreground">
                {rule.editable
                  ? 'The severity of a custom rule is in its text, as level.'
                  : 'The severity of this rule is in its text, which cannot be changed here.'}
              </p>
              {#if rule.editable && canManage}
                <Button variant="outline" size="sm" class="max-md:h-11" onclick={openYamlEditor}>Edit YAML</Button>
              {/if}
            </div>
          {/if}
        </section>

        <section aria-labelledby="rule-destinations" class={CARD}>
          {@render heading('rule-destinations', 'Destinations')}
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

        <section aria-labelledby="rule-exceptions" class={CARD}>
          {@render heading('rule-exceptions', 'Exceptions')}
          <RuleExceptionsPanel
            organizationId={loadedRuleOrgId!}
            ruleId={loadedRuleId!}
            ruleTitle={rule.title}
            {canManage}
            version={exceptionsVersion}
          />
        </section>
      </div>
    {/if}

    {#if opened.includes('history')}
      <section hidden={tab !== 'history'} aria-labelledby="rule-versions" class={CARD}>
        {@render heading('rule-versions', 'Versions')}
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
    {/if}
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
  <AddExceptionDialog
    bind:open={excepting}
    organizationId={rule.organizationId}
    ruleId={rule.id}
    ruleTitle={rule.title}
    onCreated={() => exceptionsVersion++}
  />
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
