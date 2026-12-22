<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { DetectionEvent } from '@logtide/shared';
	import type { AlertHistory, AlertRule } from '$lib/api/alerts';
	import ListPanel from '$lib/components/app/ListPanel.svelte';
	import DataTable from '$lib/components/app/DataTable.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
	import type { DataTableColumn } from '$lib/components/app/data-table';
	import { buildMatchedLogsUrl } from '$lib/components/alerts/alert-model';
	import {
		instanceLabels,
		metricAlertExploreHref,
		metricAlertRangeAround,
	} from '$lib/components/alerts/metric/metric-alert-model';
	import { formatMetricValue, METRIC_ALERT_WINDOW_MINUTES } from '@logtide/shared';
	import { formatSpanAlertValue, isScaledSpanMeasure } from '$lib/components/alerts/span/span-alert-model';
	import { markEstimated } from '$lib/components/traces/estimated';
	import EstimatedHint from '$lib/components/traces/EstimatedHint.svelte';
	import { buildTraceUrl } from '$lib/components/siem/incidents/incident-model';
	import StateBadge from '$lib/components/app/StateBadge.svelte';
	import Button from '$lib/components/ui/button/button.svelte';

	interface Props {
		alerts: AlertHistory[];
		detections: DetectionEvent[];
		rules: AlertRule[];
		projectNames: Record<string, string>;
		loading: boolean;
		hasMore: boolean;
		onLoadMore: () => void;
		empty?: Snippet;
	}

	let { alerts, detections, rules, projectNames, loading, hasMore, onLoadMore, empty }: Props =
		$props();

	type Row =
		| { kind: 'alert'; key: string; at: number; data: AlertHistory }
		| { kind: 'detection'; key: string; at: number; data: DetectionEvent };

	const toMs = (v: string | Date) => {
		const t = new Date(v).getTime();
		return Number.isNaN(t) ? 0 : t;
	};

	const rows = $derived<Row[]>(
		[
			...alerts.map((a): Row => ({ kind: 'alert', key: `a:${a.id}`, at: toMs(a.triggeredAt), data: a })),
			...detections.map(
				(d): Row => ({ kind: 'detection', key: `d:${d.id}`, at: toMs(d.time), data: d })
			),
		].sort((a, b) => b.at - a.at)
	);

	const ruleById = $derived(new Map(rules.map((r) => [r.id, r])));

	let expandedErrors = $state<Set<string>>(new Set());

	function toggleError(key: string) {
		const next = new Set(expandedErrors);
		if (next.has(key)) next.delete(key);
		else next.add(key);
		expandedErrors = next;
	}

	const capitalize = (s: string) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

	function sourceLabel(r: Row): string {
		if (r.kind === 'detection') return capitalize(r.data.category);
		if (r.data.alertType === 'metric') return 'Metric';
		if (r.data.alertType === 'span') return 'Span';
		return r.data.alertType === 'rate_of_change' ? 'Anomaly' : 'Alert';
	}

	function nameOf(r: Row): string {
		if (r.kind !== 'alert') return r.data.ruleTitle;
		const labels = instanceLabels(r.data.metricMetadata?.labels);
		return labels ? `${r.data.ruleName} (${labels})` : r.data.ruleName;
	}

	/** "95.3% (above 90%)" for a metric notification, '' otherwise. */
	function metricValueOf(h: AlertHistory): string {
		const m = h.metricMetadata;
		if (!m) return '';
		if (m.span) {
			if (m.value === null) return '';
			const shown = markEstimated(
				formatSpanAlertValue(m.value, m.span.measure),
				m.span.estimated && isScaledSpanMeasure(m.span.measure),
				m.value
			);
			return `${shown} (${m.condition} ${formatSpanAlertValue(m.threshold, m.span.measure)})`;
		}
		const name = m.source;
		return `${formatMetricValue(m.value, m.unit, name)} (${m.condition} ${formatMetricValue(m.threshold, m.unit, name)})`;
	}

	/**
	 * Explorer link of a metric rule's query, when the rule still exists: the
	 * rule's projects as the explicit scope, around the time of the notification.
	 */
	function exploreHref(h: AlertHistory): string | null {
		const config = ruleById.get(h.ruleId)?.metricConfig;
		if (!config) return null;
		const minutes = METRIC_ALERT_WINDOW_MINUTES[config.window] ?? h.timeWindow;
		return metricAlertExploreHref(config.query, metricAlertRangeAround(h.triggeredAt, minutes));
	}

	function projectOf(r: Row): string {
		const id = r.data.projectId;
		if (!id) return 'All projects';
		if (r.kind === 'alert' && r.data.projectName) return r.data.projectName;
		return projectNames[id] ?? 'Unknown project';
	}

	/** Full criteria of the rule when it still exists, else the fields the history row carries. */
	function matchedLogsHref(h: AlertHistory): string {
		const rule = ruleById.get(h.ruleId);
		return buildMatchedLogsUrl({
			projectId: rule ? rule.projectId : h.projectId,
			query: rule ? rule.query : h.query,
			service: rule ? rule.service : h.service,
			levels: rule ? rule.level : h.level,
			metadataFilters: rule ? rule.metadataFilters : h.metadataFilters,
			triggeredAt: h.triggeredAt,
			windowMinutes: h.timeWindow,
		});
	}

	function logHref(d: DetectionEvent): string {
		const project = d.projectId ? `&project=${encodeURIComponent(d.projectId)}` : '';
		return `/dashboard/logs?logId=${encodeURIComponent(d.logId)}${project}`;
	}

	// Snippets declared in the template are typed loosely by svelte-check.
	const asCell = (s: unknown) => s as Snippet<[Row]>;

	const columns: DataTableColumn<Row>[] = [
		{ key: 'name', header: 'Name', main: true, cell: asCell(nameCell) },
		{ key: 'time', header: 'Time', priority: 1, fold: 'plain', cell: asCell(timeCell) },
		{ key: 'result', header: 'Result', priority: 2, fold: 'plain', cell: asCell(resultCell) },
		{ key: 'source', header: 'Source', priority: 5, fold: sourceLabel, cell: asCell(sourceCell) },
		{ key: 'project', header: 'Project', priority: 4, fold: projectOf, cell: asCell(projectCell) },
		{ key: 'links', header: 'Links', priority: 3, fold: 'plain', cell: asCell(linksCell) },
	];
</script>

{#snippet timeCell(r: Row)}
	<Timestamp value={r.kind === 'alert' ? r.data.triggeredAt : r.data.time} showZone />
{/snippet}

{#snippet sourceCell(r: Row)}
	<span class="rounded border bg-secondary px-1.5 py-0.5 text-xs text-secondary-foreground">{sourceLabel(r)}</span>
{/snippet}

{#snippet nameCell(r: Row)}
	<span class="block truncate font-medium">{nameOf(r)}</span>
	{#if r.kind === 'alert' && r.data.metricMetadata}
		<span class="block text-xs text-muted-foreground tabular-nums" data-testid="metric-value">{metricValueOf(r.data)}</span>
		{@const span = r.data.metricMetadata?.span}
		{#if span?.estimated && isScaledSpanMeasure(span.measure)}
			<div class="mt-1"><EstimatedHint stored={span.stored} /></div>
		{/if}
		{#if span?.groups_capped}
			<span class="mt-0.5 block text-xs text-muted-foreground" data-testid="groups-capped">
				More groups exist than this rule can track, so some were not checked.
			</span>
		{/if}
	{/if}
{/snippet}

{#snippet projectCell(r: Row)}
	<span class={r.data.projectId ? '' : 'text-muted-foreground'}>{projectOf(r)}</span>
{/snippet}

{#snippet resultCell(r: Row)}
	{#if r.kind === 'detection'}
		<SeverityBadge kind="severity" value={r.data.severity} />
	{:else if r.data.notified}
		<StateBadge state="ok" label="Notified" testid="result-notified" />
	{:else if r.data.error}
		<span class="inline-flex flex-col items-start gap-1">
			<StateBadge state="failed" label="Failed" testid="result-failed" />
			<button
				type="button"
				class="text-xs text-muted-foreground underline underline-offset-2 hover:text-foreground"
				aria-expanded={expandedErrors.has(r.key)}
				onclick={() => toggleError(r.key)}
			>
				{expandedErrors.has(r.key) ? 'Hide error' : 'Show error'}
			</button>
			{#if expandedErrors.has(r.key)}
				<span class="max-w-xs whitespace-normal break-all font-mono text-xs text-destructive-text">{r.data.error}</span>
			{/if}
		</span>
	{:else}
		<StateBadge state="pending" label="Pending" testid="result-pending" />
	{/if}
{/snippet}

{#snippet linksCell(r: Row)}
	<span class="inline-flex items-center gap-x-3">
		{#if r.kind === 'alert' && r.data.alertType === 'span'}
			<!-- Alerts stored before 1.9.2 still name the view in the query. -->
			{@const query = r.data.metricMetadata?.span?.analyze_query?.replace(/^tab=analyze&?/, '')}
			{#if query}
				<a class="text-primary-text hover:underline" href="/dashboard/traces/analyze?{query}">Open in Analyze</a>
			{/if}
			{#if ruleById.has(r.data.ruleId)}
				<a class="text-primary-text hover:underline" href="/dashboard/alerts?edit={encodeURIComponent(r.data.ruleId)}">View rule</a>
			{/if}
		{:else if r.kind === 'alert' && r.data.alertType === 'metric'}
			{@const href = exploreHref(r.data)}
			{#if href}
				<a class="text-primary-text hover:underline" href={href}>Open in Explore</a>
			{/if}
			{#if ruleById.has(r.data.ruleId)}
				<a class="text-primary-text hover:underline" href="/dashboard/alerts?edit={encodeURIComponent(r.data.ruleId)}">View rule</a>
			{/if}
		{:else if r.kind === 'alert'}
			<a class="text-primary-text hover:underline" href={matchedLogsHref(r.data)}>Show matched logs</a>
			{#if ruleById.has(r.data.ruleId)}
				<a class="text-primary-text hover:underline" href="/dashboard/alerts?edit={encodeURIComponent(r.data.ruleId)}">View rule</a>
			{/if}
		{:else}
			<a class="text-primary-text hover:underline" href={logHref(r.data)}>Open log</a>
			<a class="text-primary-text hover:underline" href="/dashboard/security/rules/{encodeURIComponent(r.data.sigmaRuleId)}">View rule</a>
			{#if r.data.traceId}
				<a class="font-mono text-xs text-primary-text hover:underline" href={buildTraceUrl(r.data.traceId, r.data.projectId)}>
					{r.data.traceId.slice(0, 8)}
				</a>
			{/if}
		{/if}
	</span>
{/snippet}

<ListPanel
	label="Alert history"
	count={rows.length}
	noun={['alert', 'alerts']}
	note={hasMore ? 'More to load' : undefined}
	{loading}
>
	<DataTable {columns} {rows} rowKey={(r: Row) => r.key} {loading} {empty} />
	{#snippet footer()}
		{#if hasMore}
			<div class="flex justify-center">
				<Button type="button" variant="outline" size="sm" disabled={loading} onclick={onLoadMore}>Load more</Button>
			</div>
		{/if}
	{/snippet}
</ListPanel>
