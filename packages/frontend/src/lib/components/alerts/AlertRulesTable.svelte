<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { AlertHistory, AlertRule } from '$lib/api/alerts';
	import ListPanel from '$lib/components/app/ListPanel.svelte';
	import DataTable from '$lib/components/app/DataTable.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
	import type { DataTableColumn } from '$lib/components/app/data-table';
	import WillNotify from '$lib/components/notification-channels/WillNotify.svelte';
	import SnoozeMenu from '$lib/components/alerts/SnoozeMenu.svelte';
	import { countTriggers24h, deriveRuleState } from '$lib/components/alerts/alert-model';
	import { summarizeMetricRule } from '$lib/components/alerts/metric/metric-alert-model';
	import { summarizeSpanRule } from '$lib/components/alerts/span/span-alert-model';
	import { levelTone } from '$lib/utils/severity';
	import Button from '$lib/components/ui/button/button.svelte';
	import { Switch } from '$lib/components/ui/switch';
	import Pencil from '@lucide/svelte/icons/pencil';
	import Copy from '@lucide/svelte/icons/copy';
	import Trash2 from '@lucide/svelte/icons/trash-2';

	interface Props {
		rules: AlertRule[];
		history: AlertHistory[];
		projectNames: Record<string, string>;
		/** Display label per channel id, for example "Slack: #ops". */
		channelNames: Record<string, string>;
		loading: boolean;
		busyIds: string[];
		onToggle: (rule: AlertRule) => void;
		onEdit: (rule: AlertRule) => void;
		onDuplicate: (rule: AlertRule) => void;
		onDelete: (rule: AlertRule) => void;
		onSnooze: (rule: AlertRule, untilIso: string) => void;
		onUnsnooze: (rule: AlertRule) => void;
		/** Rule to mark as the target of a deep link (`?rule=<id>`). */
		highlightRuleId?: string | null;
		empty?: Snippet;
		/** Owners and admins change rules; members only read them. */
		canManage?: boolean;
		/** With it, rows can be chosen for bulk actions. */
		selected?: string[];
		selectable?: boolean;
		/** The history could not be read: its counts are unknown, not zero. */
		historyUnknown?: boolean;
	}

	let {
		rules,
		history,
		historyUnknown = false,
		projectNames,
		channelNames,
		loading,
		busyIds,
		onToggle,
		onEdit,
		onDuplicate,
		onDelete,
		onSnooze,
		onUnsnooze,
		highlightRuleId = null,
		empty,
		canManage = true,
		selected = $bindable([]),
		selectable = false,
	}: Props = $props();

	const isBusy = (r: AlertRule) => busyIds.includes(r.id);

	function scopeLabel(r: AlertRule): string {
		if (!r.projectId) return 'All projects';
		return projectNames[r.projectId] ?? 'Unknown project';
	}

	function channelSummary(r: AlertRule): string {
		const ids = r.channelIds ?? [];
		const names = ids.map((id) => channelNames[id]).filter((n): n is string => !!n);
		if (names.length > 0) return names.join(', ');
		return `${ids.length.toLocaleString('en-US')} ${ids.length === 1 ? 'channel' : 'channels'}`;
	}

	/** A hole in the checks is worth a line for a day. */
	const GAP_SHOWN_MS = 24 * 60 * 60_000;
	const recentGap = (r: AlertRule) => (r.lastGap && Date.now() - Date.parse(r.lastGap.to) < GAP_SHOWN_MS ? r.lastGap : null);

	// Snippets declared in the template are typed loosely by svelte-check.
	const asCell = (s: unknown) => s as Snippet<[AlertRule]>;

	const columns: DataTableColumn<AlertRule>[] = [
		{ key: 'name', header: 'Name', class: 'min-w-[10rem] md:min-w-[12rem]', cell: asCell(nameCell) },
		{ key: 'scope', header: 'Scope', class: 'hidden md:table-cell', cell: asCell(scopeCell) },
		{ key: 'state', header: 'State', cell: asCell(stateCell) },
		{ key: 'lastTriggered', header: 'Last triggered', class: 'hidden lg:table-cell', cell: asCell(lastTriggeredCell) },
		{ key: 'triggers', header: 'Triggers (24 h)', class: 'hidden lg:table-cell', cell: asCell(triggersCell) },
		{ key: 'notify', header: 'Will notify', class: 'hidden min-w-[12rem] lg:table-cell', cell: asCell(notifyCell) },
		{ key: 'enabled', header: 'Enabled', controls: true, cell: asCell(enabledCell) },
		{ key: 'actions', header: 'Actions', cell: asCell(actionsCell) },
	];
</script>

{#snippet nameCell(r: AlertRule)}
	<span class="inline-flex items-center gap-2">
		<span class="font-medium" data-rule-id={r.id}>{r.name}</span>
		{#if r.alertType === 'rate_of_change'}
			<span class="rounded border bg-secondary px-1.5 py-0.5 text-xs text-secondary-foreground">Anomaly</span>
		{:else if r.alertType === 'metric'}
			<span class="rounded border bg-secondary px-1.5 py-0.5 text-xs text-secondary-foreground" data-testid="metric-badge">Metric</span>
		{:else if r.alertType === 'span'}
			<span class="rounded border bg-secondary px-1.5 py-0.5 text-xs text-secondary-foreground" data-testid="span-badge">Span</span>
		{/if}
	</span>
	{#if r.alertType === 'metric' && r.metricConfig}
		<span class="block text-xs text-muted-foreground" data-testid="metric-summary">{summarizeMetricRule(r.metricConfig)}</span>
	{/if}
	{#if r.alertType === 'span' && r.spanConfig}
		<span class="block text-xs text-muted-foreground" data-testid="span-summary">{summarizeSpanRule(r.spanConfig)}</span>
	{/if}
	{#if r.lastError}
		<span class="block max-w-[32rem] break-words text-xs {levelTone('error').text}" data-testid="rule-error">
			Last check failed{#if r.lastErrorAt}&nbsp;(<Timestamp value={r.lastErrorAt} precision="minute" showZone />){/if}: {r.lastError}
		</span>
	{/if}
	{#if recentGap(r)}
		{@const gap = recentGap(r)!}
		<span class="block text-xs {levelTone('warn').text}" data-testid="rule-gap">
			Not checked from <Timestamp value={gap.from} precision="minute" showZone /> to <Timestamp value={gap.to} precision="minute" showZone />
		</span>
	{/if}
{/snippet}

{#snippet scopeCell(r: AlertRule)}
	<span class={r.projectId ? '' : 'text-muted-foreground'}>{scopeLabel(r)}</span>
{/snippet}

{#snippet stateCell(r: AlertRule)}
	{@const state = deriveRuleState(r)}
	<span class="inline-flex flex-col items-start gap-0.5">
		<SeverityBadge kind="state" value={state} />
		{#if state === 'snoozed' && r.snoozedUntil}
			<span class="text-xs text-muted-foreground">
				until <Timestamp value={r.snoozedUntil} precision="minute" showZone />
			</span>
		{/if}
		{#if r.enabled && r.lastError}
			<!-- The state is the one of the last check that worked. -->
			<span class="text-xs {levelTone('warn').text}" data-testid="state-stale">
				{#if r.lastEvaluatedAt}
					as of <Timestamp value={r.lastEvaluatedAt} precision="minute" showZone />
				{:else}
					never checked
				{/if}
			</span>
		{/if}
	</span>
{/snippet}

{#snippet lastTriggeredCell(r: AlertRule)}
	{#if r.lastTriggeredAt}
		<Timestamp value={r.lastTriggeredAt} precision="minute" showZone />
	{:else}
		<span class="text-muted-foreground">-</span>
	{/if}
{/snippet}

{#snippet triggersCell(r: AlertRule)}
	<span class="tabular-nums">{historyUnknown ? '-' : countTriggers24h(r, history).toLocaleString('en-US')}</span>
{/snippet}

{#snippet notifyCell(r: AlertRule)}
	{#if (r.channelIds ?? []).length > 0}
		<span class="text-sm text-muted-foreground" data-testid="notify-summary">{channelSummary(r)}</span>
	{:else}
		<WillNotify eventType="alert" projectId={r.projectId} />
	{/if}
{/snippet}

{#snippet enabledCell(r: AlertRule)}
	<Switch
		checked={r.enabled}
		disabled={isBusy(r) || !canManage}
		aria-label="{r.enabled ? 'Disable' : 'Enable'} {r.name}"
		onCheckedChange={() => onToggle(r)}
	/>
{/snippet}

{#snippet actionsCell(r: AlertRule)}
	{#if !canManage}
		<span class="text-muted-foreground">-</span>
	{:else}
	<span class="inline-flex items-center">
		<Button data-list-open
			variant="ghost"
			size="icon"
			class="h-8 w-8"
			aria-label="Edit alert {r.name}"
			disabled={isBusy(r)}
			onclick={() => onEdit(r)}
		>
			<Pencil class="h-4 w-4" aria-hidden="true" />
		</Button>
		<Button
			variant="ghost"
			size="icon"
			class="h-8 w-8"
			aria-label="Duplicate alert {r.name}"
			disabled={isBusy(r)}
			onclick={() => onDuplicate(r)}
		>
			<Copy class="h-4 w-4" aria-hidden="true" />
		</Button>
		<SnoozeMenu
			rule={r}
			busy={isBusy(r)}
			onSnooze={(until) => onSnooze(r, until)}
			onUnsnooze={() => onUnsnooze(r)}
		/>
		<Button
			variant="ghost"
			size="icon"
			class="h-8 w-8"
			aria-label="Delete alert {r.name}"
			disabled={isBusy(r)}
			onclick={() => onDelete(r)}
		>
			<Trash2 class="h-4 w-4 text-destructive-text" aria-hidden="true" />
		</Button>
	</span>
	{/if}
{/snippet}

<ListPanel label="Alert rules" count={rules.length} noun={['rule', 'rules']} {loading}>
	<DataTable
		{columns}
		rows={rules}
		rowKey={(r: AlertRule) => r.id}
		{selectable}
		bind:selected
		rowActive={(r: AlertRule) => r.id === highlightRuleId}
		onRowClick={canManage ? (r: AlertRule) => !isBusy(r) && onEdit(r) : undefined}
		{loading}
		{empty}
	/>
</ListPanel>
