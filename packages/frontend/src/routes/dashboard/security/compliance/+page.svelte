<!-- What the detection rules can show an auditor, one standard at a time, as a report to read and to print. -->
<script lang="ts">
  import { PAGE_KEYS } from '$lib/utils/page-shortcuts';
  import { browser } from '$app/environment';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { tick, untrack, type Snippet } from 'svelte';
  import { COMPLIANCE_FRAMEWORKS, type ComplianceFrameworkId, type ComplianceReport, type Project } from '@logtide/shared';
  import { authStore } from '$lib/stores/auth';
  import { currentOrganization } from '$lib/stores/organization';
  import { scopeStore } from '$lib/stores/scope';
  import { layoutStore } from '$lib/stores/layout';
  import { toastStore } from '$lib/stores/toast';
  import { projectsAPI } from '$lib/api/projects';
  import { complianceAPI } from '$lib/api/compliance';
  import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
  import StandardPicker from '$lib/components/siem/compliance/StandardPicker.svelte';
  import EvidenceReport from '$lib/components/siem/compliance/EvidenceReport.svelte';
  import ReportArticle from '$lib/components/siem/compliance/ReportArticle.svelte';
  import EditRulesDialog from '$lib/components/siem/compliance/EditRulesDialog.svelte';
  import { anchorOf, evidenceState, plural, suggestedRules, type Obstacles } from '$lib/components/siem/compliance/report-model';
  import { loadObstacles } from '$lib/components/siem/compliance/rule-obstacles';
  import { STANDARDS, isStandard, rememberStandard, rememberedStandard } from '$lib/components/siem/compliance/standards';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import ListKeys from '$lib/components/app/ListKeys.svelte';
  import ScopeBar from '$lib/components/app/ScopeBar.svelte';
  import { stateIcon } from '$lib/components/app/state-icon';
  import { SelectField } from '$lib/components/ui/select';
  import { Button } from '$lib/components/ui/button';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import CheckCheck from '@lucide/svelte/icons/check-check';
  import Download from '@lucide/svelte/icons/download';
  import Printer from '@lucide/svelte/icons/printer';

  let maxWidthClass = $state('max-w-7xl');
  let containerPadding = $state('px-4 py-6');
  $effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
  $effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

  /** In the address, so that a link opens the same report. */
  const PARAM = 'standard';
  const inAddress = $derived(page.url.searchParams.get(PARAM));

  let framework = $state<ComplianceFrameworkId>(rememberedStandard() ?? 'nis2');
  $effect.pre(() => {
    if (isStandard(inAddress)) framework = inAddress;
  });

  // Evidence is read over its own period, not the one of the explore pages.
  const PERIODS = [7, 30, 90, 180, 365];
  let days = $state(30);
  let projects = $state<Project[]>([]);
  let report = $state.raw<ComplianceReport | null>(null);
  let obstacles = $state.raw<Obstacles>(null);
  /** The check does not depend on the standard or the period: one is enough for an organization and project. */
  let obstaclesKey = '';
  let loading = $state(false);
  let saving = $state(false);
  let error = $state('');
  let sequence = 0;
  let loadedKey = '';
  /** The article whose rules are being edited. */
  let editing = $state<string | null>(null);
  let articleList = $state<HTMLElement | null>(null);

  const projectId = $derived($scopeStore.projectIds.length === 1 ? $scopeStore.projectIds[0] : undefined);
  const canManage = $derived($currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin');
  const standardName = $derived(COMPLIANCE_FRAMEWORKS.find((f) => f.id === framework)!.name);
  const suggestions = $derived(
    (report?.controls ?? []).flatMap((c) => suggestedRules(c).map((r) => ({ ruleId: r.ruleId, control: c.id })))
  );
  const edited = $derived(report?.controls.find((c) => c.id === editing) ?? null);

  function choose(id: ComplianceFrameworkId) {
    framework = id;
    rememberStandard(id);
    const url = new URL(page.url);
    url.searchParams.set(PARAM, id);
    // The article of the other standard is not here.
    url.hash = '';
    goto(url, { replaceState: true, keepFocus: true, noScroll: true });
  }

  function params() {
    const to = new Date();
    const from = new Date(to.getTime() - days * 86_400_000);
    return {
      organizationId: $currentOrganization!.id,
      projectId,
      framework,
      window: { from: from.toISOString(), to: to.toISOString() },
    };
  }

  async function load() {
    const org = $currentOrganization;
    if (!org) return;
    const current = ++sequence;
    const scope = `${org.id}|${projectId ?? ''}`;
    loading = true;
    error = '';
    try {
      // Together: a state that changes after it was read would be worse than a moment more.
      const [result, found] = await Promise.all([
        complianceAPI.getReport(params()),
        scope === obstaclesKey && obstacles ? obstacles : loadObstacles(org.id, projectId),
      ]);
      if (current !== sequence) return;
      const first = !report;
      obstacles = found;
      obstaclesKey = scope;
      report = result;
      if (first && page.url.hash) {
        await tick();
        document.getElementById(page.url.hash.slice(1))?.scrollIntoView();
      }
    } catch (e) {
      if (current === sequence) error = e instanceof Error ? e.message : 'Failed to load';
    } finally {
      if (current === sequence) loading = false;
    }
  }

  async function decide(tags: Array<{ ruleId: string; control: string }>, status: 'confirmed' | 'dismissed') {
    const org = $currentOrganization;
    if (!org || tags.length === 0) return;
    saving = true;
    try {
      for (let i = 0; i < tags.length; i += 2000) {
        await complianceAPI.decide(org.id, framework, tags.slice(i, i + 2000).map((t) => ({ ...t, status })));
      }
      await load();
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not save');
    } finally {
      saving = false;
    }
  }

  async function exportCsv() {
    try {
      const blob = await complianceAPI.exportCsv(params());
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `logtide-${framework}.csv`;
      link.click();
      URL.revokeObjectURL(url);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Export failed');
    }
  }

  // svelte-check sees two copies of the Snippet type.
  const asSnippet = (s: unknown) => s as Snippet;
  const MARK = { ok: 'text-success-text', warning: 'text-warning-text', unknown: 'text-muted-foreground' } as const;

  $effect(() => {
    const org = $currentOrganization;
    if (!browser || !org) return;
    untrack(async () => {
      try {
        const result = await projectsAPI.getProjects(org.id);
        if ($currentOrganization?.id === org.id) projects = result.projects;
      } catch {
        projects = [];
      }
    });
  });

  $effect(() => {
    const org = $currentOrganization;
    void [projectId, days, framework];
    if (!browser || !org) return;
    untrack(() => {
      // Another organization or standard never stays on screen.
      const key = `${org.id}|${framework}`;
      if (key !== loadedKey) {
        report = null;
        editing = null;
      }
      loadedKey = key;
      load();
    });
  });

  const PERIOD_KEY = { key: PAGE_KEYS.time, label: 'Choose the period' };
</script>

<svelte:head>
  <!-- The browser proposes this as the name of the PDF file. -->
  <title>{standardName} evidence report - LogTide</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
  <SecurityHeader
    section="compliance"
    description="What your detection rules can show an auditor, one standard at a time."
    more={[
      { label: 'Export as CSV', icon: Download, disabled: !report, onSelect: exportCsv },
      ...(canManage && suggestions.length > 0
        ? [
            {
              label: `Confirm ${plural(suggestions.length, 'suggestion', 'suggestions')} in all ${STANDARDS[framework].noun[1]}`,
              icon: CheckCheck,
              disabled: saving,
              onSelect: () => decide(suggestions, 'confirmed'),
            },
          ]
        : []),
    ]}
  >
    {#snippet scope()}
      <ScopeBar mode="multi" {projects} showTime={false} />
      <SelectField
        class="w-36 max-md:h-11 max-md:w-full"
        aria-label="Period"
        shortcut={PERIOD_KEY}
        value={String(days)}
        onValueChange={(v) => (days = Number(v))}
        options={PERIODS.map((period) => ({ value: String(period), label: `Last ${period} days` }))}
      />
    {/snippet}
    {#snippet primary()}
      <Button size="sm" class="max-md:h-11 max-md:flex-1" disabled={!report || loading || !!error} onclick={() => window.print()}>
        <Printer aria-hidden="true" />
        Print or save as PDF
      </Button>
    {/snippet}
  </SecurityHeader>

  <StandardPicker value={framework} onChange={choose} />

  <div class="mt-6 gap-6 xl:grid xl:grid-cols-[13rem_minmax(0,1fr)]">
    <nav aria-label="In this report" class="hidden self-start xl:sticky xl:top-6 xl:block xl:max-h-[calc(100vh-3rem)] xl:overflow-y-auto print:hidden">
      <p class="mb-2 text-sm font-medium first-letter:uppercase">{STANDARDS[framework].noun[1]}</p>
      <ListKeys list={articleList} loading={!report && !error} />
      {#if report && !error}
        <ul bind:this={articleList} class="space-y-0.5 text-sm">
          {#each report.controls as control (control.id)}
            {@const evidence = evidenceState(control, obstacles)}
            {@const Icon = stateIcon(evidence.state)}
            <li>
              <a
                href="#{anchorOf(control.id)}"
                data-list-row
                data-list-open
                class="flex items-start gap-2 rounded-md px-2 py-1.5 hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
              >
                <Icon class="mt-0.5 size-4 shrink-0 {MARK[evidence.state]}" aria-hidden="true" />
                <span class="min-w-0">{control.id}<span class="sr-only">, {evidence.label}</span></span>
              </a>
            </li>
          {/each}
        </ul>
      {:else if !error}
        <div class="space-y-2" aria-hidden="true">
          {#each [1, 2, 3, 4] as row (row)}<Skeleton class="w-full" height="1.75rem" />{/each}
        </div>
      {/if}
    </nav>

    <EvidenceReport
      {framework}
      organizationName={$currentOrganization?.name ?? ''}
      {report}
      {obstacles}
      selectedProjects={$scopeStore.projectIds.length}
      author={$authStore.user?.name}
      {loading}
      problem={error ? asSnippet(failed) : undefined}
    >
      {#each report?.controls ?? [] as control (control.id)}
        <ReportArticle {framework} {control} {obstacles} {projectId} {canManage} onEditRules={() => (editing = control.id)} />
      {/each}
    </EvidenceReport>
  </div>
</div>

<EditRulesDialog control={edited} rules={report?.rules ?? []} {canManage} {saving} onDecide={decide} onClose={() => (editing = null)} />

{#snippet failed()}
  <EmptyState variant="error" title="Could not load this report" description={error}>
    {#snippet actions()}
      <Button size="sm" variant="outline" onclick={load}>Retry</Button>
    {/snippet}
  </EmptyState>
{/snippet}
