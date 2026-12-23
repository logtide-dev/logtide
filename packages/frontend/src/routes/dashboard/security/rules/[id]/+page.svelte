<script lang="ts">
  import { untrack } from 'svelte';
  import { browser } from '$app/environment';
  import { page } from '$app/state';
  import { goto } from '$app/navigation';
  import type { DetectionEvent, SigmaRuleDetail, SigmaRuleSource, SigmaRuleState } from '@logtide/shared';
  import { currentOrganization } from '$lib/stores/organization';
  import { sigmaAPI, SigmaApiError } from '$lib/api/sigma';
  import { toastStore } from '$lib/stores/toast';
  import { layoutStore } from '$lib/stores/layout';
  import RefreshControl from '$lib/components/app/RefreshControl.svelte';
  import { createAutoRefresh } from '$lib/utils/auto-refresh.svelte';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
  import FoldSection from '$lib/components/app/FoldSection.svelte';
  import { scrollToPart } from '$lib/utils/scroll-to-part';
  import type { MoreAction } from '$lib/components/app/more-actions';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import CirclePlus from '@lucide/svelte/icons/circle-plus';
  import Copy from '@lucide/svelte/icons/copy';
  import Pencil from '@lucide/svelte/icons/pencil';
  import { Button } from '$lib/components/ui/button';
  import RuleStatus from '$lib/components/siem/rules/RuleStatus.svelte';
  import RuleSummary from '$lib/components/siem/rules/RuleSummary.svelte';
  import RuleNotices from '$lib/components/siem/rules/RuleNotices.svelte';
  import RuleBehaviour from '$lib/components/siem/rules/RuleBehaviour.svelte';
  import RuleEditSheet from '$lib/components/siem/rules/RuleEditSheet.svelte';
  import RuleDetections from '$lib/components/siem/rules/RuleDetections.svelte';
  import AddExceptionDialog from '$lib/components/siem/shared/AddExceptionDialog.svelte';
  import RuleYamlPanel from '$lib/components/siem/rules/RuleYamlPanel.svelte';
  import RuleTryPanel from '$lib/components/siem/rules/RuleTryPanel.svelte';
  import RuleVersionsPanel from '$lib/components/siem/rules/RuleVersionsPanel.svelte';
  import PromoteRulesDialog from '$lib/components/siem/rules/PromoteRulesDialog.svelte';
  import { cannotMatchNow, cannotRun, ignoresCount } from '$lib/components/siem/rules/readiness';
  import { ruleName } from '$lib/components/siem/rules/rule-name';
  import { ruleProjectIds, ruleProjects } from '$lib/components/siem/rules/rule-projects';
  import { projectsAPI } from '$lib/api/projects';
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { notificationChannelsAPI } from '$lib/api/notification-channels';
  import { duplicateRule, saveSample } from '$lib/components/siem/rules/rule-actions';
  import { MOVE_LABEL, statesFor } from '$lib/components/siem/rules/rule-states';

  /** Addresses of before, when the page had tabs, and the part each one leads to. */
  const PARTS = new Map([
    ['detections', 'rule-detections'],
    ['definition', 'rule-definition'],
    ['tuning', 'rule-tuning'],
    ['history', 'rule-history'],
  ]);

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
  let editing = $state(false);
  let showPromote = $state(false);
  let definitionOpen = $state(false);
  let historyOpen = $state(false);
  let excepting = $state(false);
  let detections = $state<ReturnType<typeof RuleDetections> | null>(null);
  let detectionsBusy = $state(false);
  let samplesAdded = $state(0);
  let exceptionsVersion = $state(0);
  let channelIds = $state<string[]>([]);

  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-6 py-8');

  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  const ruleId = $derived(page.params.id ?? '');
  const title = $derived(rule ? ruleName(rule) : { name: 'Rule', pack: null });

  const unsaved = $derived(draftYaml !== null && draftYaml !== rule?.yaml);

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
      draftYaml = null;
      editing = definitionOpen = historyOpen = false;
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
    const asked = page.url.searchParams.get('tab') ?? '';
    const part = PARTS.get(asked);
    if (!browser || !loadedRuleId || !part) return;
    if (asked === 'definition') definitionOpen = true;
    if (asked === 'history') historyOpen = true;
    return scrollToPart(part);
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

  let projects = $state.raw<Array<{ id: string; name: string }> | null>(null);
  $effect(() => {
    const org = loadedRuleOrgId;
    if (!browser || !org) return;
    projectsAPI
      .getProjects(org)
      .then((res) => (projects = res.projects.map((p) => ({ id: p.id, name: p.name }))))
      .catch(() => (projects = []));
  });
  const runsIn = $derived(rule ? ruleProjects(ruleProjectIds(rule), projects) : '');

  /** What waits for the answer of the dialog, and what the dialog says of the rule. */
  let promoting = $state.raw<{ ids: string[]; cannotMatch: string | null; run: () => Promise<void> } | null>(null);

  // Out of test only after its figures were on screen, and into production
  // without a warning only when the rule can find something.
  function toProduction(run: () => Promise<void>) {
    if (!rule) return;
    const cannotMatch = cannotMatchNow(rule);
    if (rule.state !== 'test' && !cannotMatch) return void run().catch(() => {});
    promoting = { ids: rule.state === 'test' ? [rule.id] : [], cannotMatch, run };
    showPromote = true;
  }

  function chooseState(next: SigmaRuleState) {
    if (next === 'production') toProduction(() => moveTo(next));
    else void moveTo(next).catch(() => {});
  }

  async function moveTo(next: SigmaRuleState) {
    const org = $currentOrganization;
    if (!org || !rule) return;
    const { id } = rule;
    toggling = true;
    try {
      await sigmaAPI.updateRule(id, { organizationId: org.id, state: next });
      if (rule?.id !== id) return;
      rule = { ...rule, state: next, enabled: next === 'production' };
      // The state pauses or resumes the linked alert.
      if (rule.linkedAlert) loadRule(id, org.id, true, true);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Failed to update rule');
      throw e;
    } finally {
      toggling = false;
    }
  }

  function edited(next: SigmaRuleDetail) {
    if (rule?.id !== next.id) return;
    rule = next;
    void loadRule(next.id, next.organizationId, true, true);
    void loadChannels(next.id);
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
    definitionOpen = true;
    yamlEditing = true;
    scrollToPart('rule-yaml');
  }

  function restored(next: SigmaRuleDetail) {
    rule = next;
    yamlEditing = false;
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
  const EXCEPT: MoreAction = { label: 'Add exception', icon: CirclePlus, onSelect: () => (excepting = true) };
  const move = (state: SigmaRuleState): MoreAction => ({
    label: MOVE_LABEL[state],
    disabled: toggling,
    onSelect: () => void chooseState(state),
  });

  /** The next step of the rule. One that runs is tuned, one that cannot run is changed. */
  const primaryAction = $derived.by<MoreAction | null>(() => {
    if (!rule || !canManage) return null;
    if (rule.state === 'test') return move('production');
    if (rule.state === 'production') return EXCEPT;
    if (!cannotRun(rule)) return move('test');
    return rule.editable ? EDIT : COPY;
  });
  const moreActions = $derived.by<MoreAction[]>(() => {
    const r = rule;
    if (!r || !canManage) return [];
    const all: MoreAction[] = [
      EXCEPT,
      r.editable ? EDIT : COPY,
      ...statesFor(r).filter((s) => s.value !== r.state).map((s) => move(s.value)),
      { label: 'Delete rule', icon: Trash2, destructive: true, onSelect: () => (showDelete = true) },
    ];
    return all.filter((a) => a.label !== primaryAction?.label);
  });

  function reloadAfterSave() {
    const org = $currentOrganization;
    if (!org || !rule) return;
    loadRule(rule.id, org.id, true);
    // The figures above come with the rule: the list below them must be as new.
    void detections?.reload(true);
  }
</script>

<svelte:head>
  <title>{rule ? `${title.name} - Detection rules` : 'Detection rule'} - LogTide</title>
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
    <div class="space-y-4" role="status" aria-label="Loading rule">
      <div class="h-52 animate-pulse rounded-lg border bg-muted/40"></div>
      <div class="h-72 animate-pulse rounded-lg border bg-muted/40"></div>
      <div class="h-56 animate-pulse rounded-lg border bg-muted/40"></div>
    </div>
  {:else}
    <SecurityHeader
      section="rules"
      title={title.name}
      breadcrumbs={[
        { label: 'Rules', href: '/dashboard/security/rules' },
        { label: title.name },
      ]}
      more={moreActions}
    >
      {#snippet meta()}
        <SeverityBadge kind="severity" value={rule!.level} />
        <RuleStatus rule={rule!} />
        {#if title.pack}<span class="text-sm text-muted-foreground">{title.pack}</span>{/if}
      {/snippet}
      {#snippet scope()}<RefreshControl refresh={autoRefresh} busy={loading || detectionsBusy} />{/snippet}
      {#snippet primary()}
        {#if primaryAction === EXCEPT}
          <Button size="sm" class="h-9 max-md:h-11 max-md:flex-1" onclick={EXCEPT.onSelect} {@attach shortcutKey(PAGE_KEYS.create, 'Add exception')}>
            {EXCEPT.label}
          </Button>
        {:else if primaryAction}
          <Button size="sm" class="h-9 max-md:h-11 max-md:flex-1" disabled={primaryAction.disabled} onclick={primaryAction.onSelect}>
            {primaryAction.label}
          </Button>
        {/if}
      {/snippet}
    </SecurityHeader>

    <RuleNotices {rule} />

    <div class="space-y-4">
      <RuleSummary {rule} projects={runsIn} />

      <div id="rule-detections" tabindex="-1" class="scroll-mt-4 focus:outline-none">
        <RuleDetections
          bind:this={detections}
          bind:busy={detectionsBusy}
          organizationId={loadedRuleOrgId!}
          ruleId={loadedRuleId!}
          {canManage}
          inTest={rule.state === 'test'}
          offerTest={rule.state === 'test' || rule.testHits7d > 0}
          onSample={canManage ? keepSample : undefined}
        />
      </div>

      <div id="rule-tuning" tabindex="-1" class="scroll-mt-4 focus:outline-none">
        <RuleBehaviour
          {rule}
          organizationId={loadedRuleOrgId!}
          {canManage}
          {channelIds}
          projects={runsIn}
          {exceptionsVersion}
          onEdit={() => (editing = true)}
          onConverted={(next) => {
            rule = next;
            loadChannels(next.id);
          }}
        />
      </div>

      <FoldSection
        id="rule-definition"
        title="Definition"
        note={unsaved ? 'You have unsaved changes' : 'The text of the rule, and trying it on past logs and samples'}
        bind:open={definitionOpen}
      >
        <div id="rule-yaml" tabindex="-1" class="scroll-mt-4 space-y-3 focus:outline-none">
          {#if !rule.editable && canManage}
            <p class="text-sm text-muted-foreground">
              {NOT_EDITABLE[rule.source] ?? 'The text of this rule cannot be changed here.'} To change what it looks for,
              make a custom copy.
            </p>
            <Button variant="outline" size="sm" class="max-md:h-11" onclick={COPY.onSelect}>{COPY.label}</Button>
          {/if}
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
        </div>
        <div class="mt-6 border-t pt-4">
          <RuleTryPanel
            organizationId={loadedRuleOrgId!}
            ruleId={loadedRuleId!}
            ruleTitle={rule.title}
            {canManage}
            {draftYaml}
            version="{rule.updatedAt}:{samplesAdded}"
            onExceptionAdded={() => exceptionsVersion++}
          />
        </div>
      </FoldSection>

      <FoldSection id="rule-history" title="History" note="Every change of the text, and who made it" bind:open={historyOpen}>
        <RuleVersionsPanel
          organizationId={loadedRuleOrgId!}
          ruleId={loadedRuleId!}
          {canManage}
          editable={rule.editable}
          source={rule.source}
          version={String(rule.updatedAt)}
          onRestored={restored}
        />
      </FoldSection>
    </div>
  {/if}
</div>

{#if rule && canManage}
  <AddExceptionDialog
    bind:open={excepting}
    organizationId={rule.organizationId}
    ruleId={rule.id}
    ruleTitle={rule.title}
    onCreated={() => exceptionsVersion++}
  />
  <RuleEditSheet
    bind:open={editing}
    {rule}
    organizationId={rule.organizationId}
    projects={projects ?? []}
    onSaved={edited}
    onProduction={toProduction}
    onEditYaml={openYamlEditor}
  />
  <PromoteRulesDialog
    bind:open={showPromote}
    organizationId={rule.organizationId}
    ids={promoting?.ids ?? []}
    others={promoting?.ids.length ? 0 : 1}
    cannotMatch={promoting?.cannotMatch ? 1 : 0}
    cannotMatchReason={promoting?.cannotMatch}
    onConfirm={async () => promoting?.run()}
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
