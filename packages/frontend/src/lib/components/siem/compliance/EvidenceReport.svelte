<!-- The report itself: this and nothing else goes on paper. Always there, so that its disclaimer always is. -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import { COMPLIANCE_DISCLAIMER, COMPLIANCE_FRAMEWORKS, DETECTION_RETENTION_DAYS, type ComplianceFrameworkId, type ComplianceReport } from '@logtide/shared';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import { displayPreferences } from '$lib/stores/display-preferences';
  import { formatDateShort, formatTimestamp } from '$lib/utils/datetime';
  import { summaryText, type Obstacles } from './report-model';
  import { STANDARDS } from './standards';

  interface Props {
    framework: ComplianceFrameworkId;
    organizationName: string;
    /** Null while it loads. */
    report: ComplianceReport | null;
    obstacles: Obstacles;
    /** Projects picked at the top of the page: the report is about one, or about all. */
    selectedProjects: number;
    /** Who is signed in. */
    author?: string;
    loading: boolean;
    /** In place of the articles. */
    problem?: Snippet;
    children: Snippet;
  }

  let { framework, organizationName, report, obstacles, selectedProjects, author, loading, problem, children }: Props = $props();

  const name = $derived(COMPLIANCE_FRAMEWORKS.find((f) => f.id === framework)!.name);
  // The formatters read the time zone and the clock when they are called.
  const period = $derived.by(() => {
    void $displayPreferences;
    return report ? `${formatDateShort(report.evidenceFrom)} to ${formatDateShort(report.to)}` : '';
  });
  const made = $derived.by(() => {
    void $displayPreferences;
    if (!report) return '';
    const at = `${formatDateShort(report.to)}, ${formatTimestamp(report.to, { precision: 'minute', withDate: false, withZone: true })}`;
    return author ? `${at}, by ${author}` : at;
  });
  const facts = $derived([
    { label: 'Organization', value: report?.organizationName ?? organizationName },
    { label: 'Projects', value: report ? (report.projectName ?? 'All projects') : '' },
    { label: 'Period', value: period },
    { label: 'Made', value: made },
  ]);
</script>

<article id="compliance-report" class="min-w-0 rounded-lg border bg-card text-card-foreground" aria-labelledby="compliance-title" aria-busy={loading}>
  <header class="space-y-4 px-4 py-6 md:px-6 print:px-0 print:pt-0">
    <h2 id="compliance-title" class="text-xl font-semibold tracking-tight">{name}, evidence from detection rules</h2>
    <dl class="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2 print:grid-cols-2" data-testid="report-subject">
      {#each facts as fact (fact.label)}
        <div class="flex min-w-0 gap-2">
          <dt class="w-24 shrink-0 text-muted-foreground">{fact.label}</dt>
          <dd class="min-w-0 flex-1 break-words">
            {#if fact.value}{fact.value}{:else if problem}Not loaded{:else}<Skeleton class="w-40 max-w-full" height="1.25rem" />{/if}
          </dd>
        </div>
      {/each}
    </dl>
    {#if report}
      <p class="font-medium" data-testid="report-summary">{summaryText(report, STANDARDS[framework].noun)}</p>
      <p class="text-xs text-muted-foreground">
        {#if selectedProjects > 1}
          {selectedProjects} projects are selected: this report shows all of them.
        {/if}
        {#if report.evidenceFrom !== report.from}
          Detections are kept {DETECTION_RETENTION_DAYS} days, so nothing older is here.
        {/if}
        Logs are kept {report.logRetentionDays} days. The audit log is on
        {report.auditRetentionDays ? `and kept ${report.auditRetentionDays} days` : 'and not cut by age'}.
        {#if !obstacles}
          LogTide could not check whether the rules can match your logs, so this is not in the report.
        {/if}
      </p>
    {:else if !problem}
      <Skeleton class="w-3/4" height="1.5rem" />
      <Skeleton class="w-1/2" height="1rem" />
    {/if}
    <p class="text-xs text-muted-foreground" role="note">{COMPLIANCE_DISCLAIMER}</p>
  </header>

  {#if problem}
    <div class="border-t p-4">{@render problem()}</div>
  {:else if report}
    <div class="divide-y divide-border border-t">{@render children()}</div>
  {:else}
    <div class="space-y-6 border-t px-4 py-6 md:px-6">
      {#each [1, 2, 3] as row (row)}<Skeleton class="w-full" height="16rem" />{/each}
    </div>
  {/if}
</article>

<style>
  /*
   * Only the report goes on paper. Each rule asks for the report first: this sheet stays loaded after the
   * page is left, and must not empty the printout of another one.
   */
  @media print {
    :global(body:has(#compliance-report) *:not(:has(#compliance-report)):not(#compliance-report):not(#compliance-report *)) {
      display: none !important;
    }
    /* What holds the report: no menu margin, no height of the window, nothing that stops a page break. */
    :global(html:has(#compliance-report)),
    :global(body:has(#compliance-report)),
    :global(body *:has(#compliance-report)) {
      display: block !important;
      position: static !important;
      min-height: 0 !important;
      width: auto !important;
      max-width: none !important;
      margin: 0 !important;
      padding: 0 !important;
      overflow: visible !important;
      background: none !important;
    }
    #compliance-report {
      border: 0;
      border-radius: 0;
      background: none;
    }
    /* An article a page, the first one under the title. */
    #compliance-report > div > :global(section + section) {
      break-before: page;
      border-top: 0;
    }
  }
</style>
