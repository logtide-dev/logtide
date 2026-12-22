<script lang="ts">
	import type { Snippet } from 'svelte';
	import type { ChannelDisplayType } from '@logtide/shared';
	import type { AlertHistory, AlertRule } from '$lib/api/alerts';
	import type { NotificationRoutingPreview } from '$lib/api/notification-routing';
	import ListPanel from '$lib/components/app/ListPanel.svelte';
	import DataTable from '$lib/components/app/DataTable.svelte';
	import MoreActions from '$lib/components/app/MoreActions.svelte';
	import StateBadge from '$lib/components/app/StateBadge.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import type { DataTableColumn } from '$lib/components/app/data-table';
	import type { MoreAction } from '$lib/components/app/more-actions';
	import DestinationIcons from '$lib/components/notification-channels/DestinationIcons.svelte';
	import WillNotify from '$lib/components/notification-channels/WillNotify.svelte';
	import SnoozeDialog from '$lib/components/alerts/SnoozeDialog.svelte';
	import { countTriggers24h, deriveRuleState, describeRule, RULE_STATE_LABEL } from '$lib/components/alerts/alert-model';
	import { levelTone } from '$lib/utils/severity';
	import Pencil from '@lucide/svelte/icons/pencil';
	import Copy from '@lucide/svelte/icons/copy';
	import History from '@lucide/svelte/icons/history';
	import Bell from '@lucide/svelte/icons/bell';
	import BellOff from '@lucide/svelte/icons/bell-off';
	import Power from '@lucide/svelte/icons/power';
	import Trash2 from '@lucide/svelte/icons/trash-2';

	type Destination = { name: string; type: ChannelDisplayType };

	interface Props {
		rules: AlertRule[];
		history: AlertHistory[];
		projectNames: Record<string, string>;
		/** Name and type of each destination, by id. */
		channels: Record<string, Destination>;
		loading: boolean;
		busyIds: string[];
		/** The history of a rule: what a click on its row opens. */
		historyHref: (rule: AlertRule) => string;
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
		channels,
		loading,
		busyIds,
		historyHref,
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

	/** The destinations of its own that are known; one that was deleted, or could not be read, is not. */
	const destinationsOf = (r: AlertRule) => (r.channelIds ?? []).map((id) => channels[id]).filter((c): c is Destination => !!c);

	const routed = (preview: NotificationRoutingPreview): Destination[] =>
		preview.destinations.map((d) => channels[d.id] ?? { name: d.name, type: d.type as ChannelDisplayType });

	const TYPE_WORD: Partial<Record<AlertRule['alertType'], string>> = { rate_of_change: 'Anomaly', metric: 'Metric', span: 'Span' };

	let snoozeOpen = $state(false);
	let snoozing = $state<AlertRule | null>(null);

	function actionsOf(r: AlertRule): MoreAction[] {
		const disabled = isBusy(r);
		const open: MoreAction = { label: 'Show history', icon: History, href: historyHref(r) };
		if (!canManage) return [open];
		return [
			open,
			{ label: 'Edit', icon: Pencil, disabled, onSelect: () => onEdit(r) },
			{ label: 'Duplicate', icon: Copy, disabled, onSelect: () => onDuplicate(r) },
			deriveRuleState(r) === 'snoozed'
				? { label: 'Unsnooze', icon: Bell, disabled, onSelect: () => onUnsnooze(r) }
				: {
						label: 'Snooze...',
						icon: BellOff,
						disabled: disabled || !r.enabled,
						onSelect: () => {
							snoozing = r;
							snoozeOpen = true;
						},
					},
			{ label: r.enabled ? 'Turn off' : 'Turn on', icon: Power, disabled, onSelect: () => onToggle(r) },
			{ label: 'Delete', icon: Trash2, destructive: true, disabled, onSelect: () => onDelete(r) },
		];
	}

	/** A hole in the checks is worth a line for a day. */
	const GAP_SHOWN_MS = 24 * 60 * 60_000;
	const recentGap = (r: AlertRule) => (r.lastGap && Date.now() - Date.parse(r.lastGap.to) < GAP_SHOWN_MS ? r.lastGap : null);

	// Snippets declared in the template are typed loosely by svelte-check.
	const asCell = (s: unknown) => s as Snippet<[AlertRule]>;

	const columns: DataTableColumn<AlertRule>[] = [
		{ key: 'name', header: 'Name', main: true, cell: asCell(nameCell) },
		{ key: 'state', header: 'State', priority: 1, fold: 'plain', cell: asCell(stateCell) },
		{ key: 'lastTriggered', header: 'Last triggered', priority: 2, cell: asCell(lastTriggeredCell) },
		{ key: 'notify', header: 'Notifies', priority: 3, cell: asCell(notifyCell) },
		{ key: 'actions', header: 'Actions', cell: asCell(actionsCell) },
	];
</script>

{#snippet nameCell(r: AlertRule)}
	{@const watches = describeRule(r, scopeLabel(r))}
	<a
		href={historyHref(r)}
		data-rule-id={r.id}
		class="block truncate rounded-sm font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
	>
		{r.name}
	</a>
	<p class="truncate text-xs text-muted-foreground" data-testid={r.alertType === 'metric' || r.alertType === 'span' ? `${r.alertType}-summary` : 'rule-summary'}>
		{#if TYPE_WORD[r.alertType]}<span data-testid="{r.alertType}-badge">{TYPE_WORD[r.alertType]}</span>{' · '}{/if}{watches}
	</p>
	{#if r.lastError}
		<p class="truncate text-xs {levelTone('error').text}" data-testid="rule-error">
			Last check failed{#if r.lastErrorAt}&nbsp;(<Timestamp value={r.lastErrorAt} relative />){/if}: {r.lastError}
		</p>
	{/if}
	{#if recentGap(r)}
		{@const gap = recentGap(r)!}
		<p class="truncate text-xs {levelTone('warn').text}" data-testid="rule-gap">
			Not checked from <Timestamp value={gap.from} precision="minute" /> to <Timestamp value={gap.to} precision="minute" showZone />
		</p>
	{/if}
{/snippet}

{#snippet stateCell(r: AlertRule)}
	{@const state = deriveRuleState(r)}
	<StateBadge {state} label={RULE_STATE_LABEL[state]} />
	{#if state === 'snoozed' && r.snoozedUntil}
		<span class="block text-xs text-muted-foreground">until <Timestamp value={r.snoozedUntil} precision="minute" /></span>
	{/if}
	{#if r.enabled && r.lastError}
		<!-- The state is the one of the last check that worked. -->
		<span class="block text-xs {levelTone('warn').text}" data-testid="state-stale">
			{#if r.lastEvaluatedAt}
				as of <Timestamp value={r.lastEvaluatedAt} relative />
			{:else}
				never checked
			{/if}
		</span>
	{/if}
{/snippet}

{#snippet lastTriggeredCell(r: AlertRule)}
	{@const count = historyUnknown && typeof r.triggersLast24h !== 'number' ? 0 : countTriggers24h(r, history)}
	{#if r.lastTriggeredAt}
		<Timestamp value={r.lastTriggeredAt} relative />
	{:else if count === 0}
		<span class="text-muted-foreground">Never</span>
	{/if}
	{#if count > 0}
		<span class="block text-xs tabular-nums text-muted-foreground">{count.toLocaleString('en-US')} in 24 h</span>
	{/if}
{/snippet}

{#snippet routedTo(preview: NotificationRoutingPreview | null, failed: boolean)}
	{#if failed}
		<span class="text-xs text-muted-foreground">Unknown</span>
	{:else if preview && (preview.destinations.length > 0 || preview.fallback)}
		<span class="flex items-center gap-1.5">
			{#if preview.destinations.length > 0}<DestinationIcons destinations={routed(preview)} />{/if}
			{#if preview.fallback}<span class="text-xs text-muted-foreground">Owners and admins</span>{/if}
		</span>
	{:else if preview}
		<span class="text-xs {levelTone('warn').text}">Nobody</span>
	{/if}
{/snippet}

{#snippet notifyCell(r: AlertRule)}
	{@const own = destinationsOf(r)}
	{@const count = (r.channelIds ?? []).length}
	{#if own.length > 0}
		<DestinationIcons destinations={own} />
	{:else if count > 0}
		<span class="text-xs text-muted-foreground">{count.toLocaleString('en-US')} {count === 1 ? 'destination' : 'destinations'}</span>
	{:else}
		<WillNotify eventType="alert" projectId={r.projectId}>
			{#snippet children(preview, failed)}{@render routedTo(preview, failed)}{/snippet}
		</WillNotify>
	{/if}
{/snippet}

{#snippet actionsCell(r: AlertRule)}
	<MoreActions row label="Actions for {r.name}" actions={actionsOf(r)} />
{/snippet}

{#snippet mobileRow(r: AlertRule)}
	<div class="flex items-start gap-2">
		<div class="min-w-0 flex-1">{@render nameCell(r)}</div>
		{@render actionsCell(r)}
	</div>
	<div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1.5 text-xs">
		<span>{@render stateCell(r)}</span>
		<span>{@render lastTriggeredCell(r)}</span>
		{@render notifyCell(r)}
	</div>
{/snippet}

<ListPanel label="Alert rules" count={rules.length} noun={['rule', 'rules']} {loading}>
	<DataTable
		{columns}
		rows={rules}
		rowKey={(r: AlertRule) => r.id}
		{selectable}
		bind:selected
		rowActive={(r: AlertRule) => r.id === highlightRuleId}
		rowHref={historyHref}
		mobileRow={asCell(mobileRow)}
		mobileSkeletonClass="h-28"
		rowLabel={(r: AlertRule) => r.name}
		{loading}
		{empty}
	/>
</ListPanel>

<SnoozeDialog bind:open={snoozeOpen} rule={snoozing} {onSnooze} />
