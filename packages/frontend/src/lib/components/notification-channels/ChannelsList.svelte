<script lang="ts">
	import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
	import { notificationChannelsStore } from '$lib/stores/notification-channels';
	import { organizationStore } from '$lib/stores/organization';
	import { toastStore } from '$lib/stores/toast';
	import Button from '$lib/components/ui/button/button.svelte';
	import Badge from '$lib/components/ui/badge/badge.svelte';
	import { Switch } from '$lib/components/ui/switch';
	import {
		DropdownMenu,
		DropdownMenuContent,
		DropdownMenuItem,
		DropdownMenuSeparator,
		DropdownMenuTrigger,
	} from '$lib/components/ui/dropdown-menu';
	import ListPanel from '$lib/components/app/ListPanel.svelte';
	import DataTable from '$lib/components/app/DataTable.svelte';
	import EmptyState from '$lib/components/app/EmptyState.svelte';
	import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
	import type { DataTableColumn } from '$lib/components/app/data-table';
	import CreateChannelDialog from './CreateChannelDialog.svelte';
	import DestinationTypeIcon from './DestinationTypeIcon.svelte';
	import { destinationLabel, displayTypeOf } from './destination-types';
	import Spinner from '$lib/components/Spinner.svelte';
	import {
		notificationChannelsAPI,
		type ChannelUsage,
		type NotificationChannel,
	} from '$lib/api/notification-channels';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import { explainDeliveryError } from '$lib/utils/delivery-error';
	import { NOTIFICATION_EVENT_LABELS } from '@logtide/shared';
	import { goto } from '$app/navigation';
	import { untrack, type Snippet } from 'svelte';
	import Plus from '@lucide/svelte/icons/plus';
	import MoreHorizontal from '@lucide/svelte/icons/more-horizontal';
	import Pencil from '@lucide/svelte/icons/pencil';
	import Trash2 from '@lucide/svelte/icons/trash-2';
	import TestTube from '@lucide/svelte/icons/test-tube';
	import History from '@lucide/svelte/icons/history';

	interface Props {
		/** Admins and owners can change destinations; everyone else sees a read-only list. */
		canManage?: boolean;
		/** Bound by the page so its header button can open the create dialog. */
		createOpen?: boolean;
	}

	let { canManage = true, createOpen = $bindable(false) }: Props = $props();

	let currentOrg = $derived($organizationStore.currentOrganization);
	let channels = $derived($notificationChannelsStore.channels);
	let loading = $derived($notificationChannelsStore.loading);
	let loadError = $derived($notificationChannelsStore.error);

	// Load destinations when org changes
	$effect(() => {
		if (currentOrg?.id) {
			notificationChannelsStore.load(currentOrg.id);
		}
	});

	// Null until it is known, or when it could not be read: the list works without it.
	let usage = $state<Record<string, ChannelUsage> | null>(null);
	let usageFailed = $state(false);

	async function loadUsage(organizationId: string) {
		try {
			const result = await notificationChannelsAPI.getUsage(organizationId);
			if (organizationId !== currentOrg?.id) return;
			usage = result;
			usageFailed = false;
		} catch {
			usage = null;
			usageFailed = true;
		}
	}

	$effect(() => {
		const id = currentOrg?.id;
		if (!id) return;
		usage = null;
		untrack(() => void loadUsage(id));
	});

	const RULE_KINDS: Record<ChannelUsage['rules'][number]['kind'], string> = {
		alert_rule: 'Alert rule',
		sigma_rule: 'Detection rule',
		monitor: 'Monitor',
		error_group: 'Error group',
		detector: 'Anomaly detector',
		project_health: 'Project health',
	};

	function plural(count: number, one: string): string {
		return `${count.toLocaleString('en-US')} ${one}${count === 1 ? '' : 's'}`;
	}

	const isUnused = ({ rules, defaults, openIncidents }: ChannelUsage) =>
		rules.length === 0 && defaults.length === 0 && openIncidents === 0;

	function usageSummary({ rules, defaults, openIncidents }: ChannelUsage): string {
		return [
			rules.length && plural(rules.length, 'rule'),
			defaults.length && plural(defaults.length, 'default'),
			openIncidents && plural(openIncidents, 'open incident'),
		]
			.filter(Boolean)
			.join(', ');
	}

	let editingChannel = $state<NotificationChannel | null>(null);
	let deleteOpen = $state(false);
	let channelToDelete = $state<NotificationChannel | null>(null);
	let testingId = $state<string | null>(null);

	$effect(() => {
		if (!deleteOpen) channelToDelete = null;
	});

	const doomed = $derived(channelToDelete ? (usage?.[channelToDelete.id] ?? null) : null);
	const orphanedRules = $derived(doomed?.rules.filter((r) => r.otherDestinations === 0 && !r.noFallback) ?? []);
	const silencedRules = $derived(doomed?.rules.filter((r) => r.otherDestinations === 0 && r.noFallback) ?? []);
	const keptRules = $derived(doomed ? doomed.rules.length - orphanedRules.length - silencedRules.length : 0);
	const emptiedDefaults = $derived(doomed?.defaults.filter((d) => d.otherDestinations === 0) ?? []);

	async function handleToggleEnabled(channel: NotificationChannel) {
		if (!currentOrg) return;

		try {
			await notificationChannelsStore.update(channel.id, currentOrg.id, {
				enabled: !channel.enabled,
			});
			toastStore.success(`Destination ${channel.enabled ? 'disabled' : 'enabled'}`);
		} catch (err) {
			toastStore.error(err instanceof Error ? err.message : 'Failed to update destination');
		}
	}

	async function handleTest(channel: NotificationChannel) {
		if (!currentOrg) return;

		testingId = channel.id;
		try {
			const result = await notificationChannelsStore.test(channel.id, currentOrg.id);
			if (result.success) {
				toastStore.success('Test notification sent');
			} else {
				toastStore.error(result.error || 'Test failed');
			}
		} catch (err) {
			toastStore.error(err instanceof Error ? err.message : 'Test failed');
		} finally {
			testingId = null;
		}
	}

	async function handleDelete() {
		if (!currentOrg || !channelToDelete) return;

		try {
			await notificationChannelsStore.delete(channelToDelete.id, currentOrg.id);
			toastStore.success('Destination deleted');
		} catch (err) {
			toastStore.error(err instanceof Error ? err.message : 'Failed to delete destination');
			throw err;
		}
	}

	function getTargetSummary(channel: NotificationChannel): string {
		if (channel.type === 'email') {
			const config = channel.config as { recipients?: string[] };
			const count = config.recipients?.length ?? 0;
			return `${count.toLocaleString('en-US')} recipient${count !== 1 ? 's' : ''}`;
		}
		if (channel.type === 'pagerduty') {
			return 'Routing key set';
		}
		if (channel.type === 'telegram') {
			return `Chat ${(channel.config as { chatId?: string }).chatId ?? ''}`;
		}
		if (channel.type === 'pushover') return 'Keys set';
		if (channel.type === 'jsm') return 'API key set';
		if (channel.type === 'ntfy') {
			const { serverUrl = '', topic } = channel.config as { serverUrl?: string; topic?: string };
			const host = URL.canParse(serverUrl) ? new URL(serverUrl).host : serverUrl;
			// Members only get the host: whoever knows a topic can use it.
			return topic && canManage ? `${host}/${topic}` : host;
		}
		const config = channel.config as { url?: string };
		try {
			return new URL(config.url ?? '').hostname;
		} catch {
			return config.url ?? '';
		}
	}

	const deliveriesHref = (channel: NotificationChannel) =>
		`/dashboard/settings/notifications/delivery-log?destination=${channel.id}`;

	// Top-level snippets are typed as plain functions; DataTable wants branded Snippets.
	const asCell = (cell: unknown) => cell as Snippet<[NotificationChannel]>;

	// Width: with the settings menu beside it the table has about 850px at 1440, so the
	// target sits under the type, and "Used by" and "Last delivery" wait for wider screens.
	const baseColumns: DataTableColumn<NotificationChannel>[] = [
		{ key: 'name', header: 'Name', class: 'min-w-[9rem] px-3', cell: asCell(nameCell) },
		{ key: 'type', header: 'Type and target', class: 'px-3', cell: asCell(typeCell) },
		{ key: 'usage', header: 'Used by', class: 'hidden px-3 xl:table-cell', cell: asCell(usageCell) },
		{ key: 'delivery', header: 'Last delivery', class: 'hidden min-w-[9rem] px-3 min-[1400px]:table-cell', cell: asCell(deliveryCell) },
		{ key: 'enabled', header: 'Enabled', class: 'w-[90px] px-3', cell: asCell(enabledCell) },
	];
	const actionColumn: DataTableColumn<NotificationChannel> = {
		key: 'actions',
		header: 'Actions',
		class: 'w-[70px] px-3',
		cell: asCell(actionsCell),
	};
	const columns = $derived(canManage ? [...baseColumns, actionColumn] : baseColumns);
</script>

{#snippet nameCell(channel: NotificationChannel)}
	<div class="min-w-0">
		<div class="flex flex-wrap items-center gap-2">
			<span class="font-medium">{channel.name}</span>
			{#if channel.secretState === 'reconnect'}
				<Badge variant="destructive">Reconnect</Badge>
			{:else if channel.secretState === 'plain'}
				<Badge variant="outline">Not encrypted</Badge>
			{/if}
		</div>
		{#if channel.description}
			<div class="text-sm text-muted-foreground">{channel.description}</div>
		{/if}
		{#if usage?.[channel.id]?.lastError}
			<div class="text-xs text-destructive-text max-md:hidden min-[1400px]:hidden">Last delivery failed</div>
		{/if}
	</div>
{/snippet}

{#snippet typeCell(channel: NotificationChannel)}
	<div class="flex items-center gap-2">
		<DestinationTypeIcon type={displayTypeOf(channel)} />
		<div class="min-w-0">
			<span class="block text-sm">{destinationLabel(channel)}</span>
			<span class="block max-w-[14rem] break-words text-sm text-muted-foreground">{getTargetSummary(channel)}</span>
		</div>
	</div>
{/snippet}

{#snippet usageCell(channel: NotificationChannel)}
	{@const used = usage?.[channel.id]}
	{#if !used}
		<span class="text-sm text-muted-foreground">{usageFailed ? 'Unknown' : '...'}</span>
	{:else if isUnused(used)}
		<span class="text-sm text-muted-foreground">Not used</span>
	{:else}
		<details class="text-sm">
			<summary class="cursor-pointer rounded focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
				{usageSummary(used)}
			</summary>
			<ul class="mt-1 max-w-xs space-y-0.5 text-xs text-muted-foreground">
				{#each used.defaults as d (d.eventType)}
					<li>Default for {NOTIFICATION_EVENT_LABELS[d.eventType]}</li>
				{/each}
				{#each used.rules as r (r.kind + r.id)}
					<li class="break-words">{RULE_KINDS[r.kind]}: {r.name}</li>
				{/each}
				{#if used.openIncidents > 0}
					<li>Updates of {plural(used.openIncidents, 'open incident')}</li>
				{/if}
			</ul>
		</details>
	{/if}
{/snippet}

{#snippet deliveryCell(channel: NotificationChannel)}
	{@const used = usage?.[channel.id]}
	{#if !used}
		<span class="text-sm text-muted-foreground">{usageFailed ? 'Unknown' : '...'}</span>
	{:else}
		<div class="max-w-xs space-y-0.5 text-sm">
			<div class="text-muted-foreground">
				{#if used.lastDeliveredAt}
					{#if channel.type === 'email'}Sent{/if}
					<Timestamp value={used.lastDeliveredAt} relative />
				{:else}
					None yet
				{/if}
			</div>
			{#if used.lastError}
				<div class="text-xs text-destructive-text">
					Failed <Timestamp value={used.lastError.at} relative />:
					{explainDeliveryError(used.lastError.message) ?? used.lastError.message}
				</div>
			{/if}
			<!-- Email is not in the delivery log. -->
			{#if channel.type !== 'email'}
				<a
					class="text-xs text-primary-text hover:underline"
					href={deliveriesHref(channel)}
					aria-label={`Deliveries of ${channel.name}`}
				>
					View deliveries
				</a>
			{/if}
		</div>
	{/if}
{/snippet}

{#snippet mobileRow(channel: NotificationChannel)}
	<div class="space-y-2">
		<div class="flex items-start justify-between gap-2">
			<div class="min-w-0 break-words">{@render nameCell(channel)}</div>
			<div class="flex shrink-0 items-center gap-1">
				{@render enabledCell(channel)}
				{#if canManage}{@render actionsCell(channel)}{/if}
			</div>
		</div>
		{@render typeCell(channel)}
		<div class="flex items-start gap-1.5 text-sm">
			<span class="shrink-0 text-muted-foreground">Used by:</span>
			<div class="min-w-0">{@render usageCell(channel)}</div>
		</div>
		<div class="flex items-start gap-1.5 text-sm">
			<span class="shrink-0 text-muted-foreground">Last delivery:</span>
			<div class="min-w-0">{@render deliveryCell(channel)}</div>
		</div>
	</div>
{/snippet}

{#snippet enabledCell(channel: NotificationChannel)}
	<Switch
		checked={channel.enabled}
		disabled={!canManage}
		aria-label={`Enable ${channel.name}`}
		onCheckedChange={() => handleToggleEnabled(channel)}
	/>
{/snippet}

{#snippet actionsCell(channel: NotificationChannel)}
	<DropdownMenu>
		<DropdownMenuTrigger>
			{#snippet child({ props })}
				<Button
					{...props}
					variant="ghost"
					size="icon"
					class="h-8 w-8"
					aria-label={`Actions for ${channel.name}`}
				>
					<MoreHorizontal class="h-4 w-4" aria-hidden="true" />
				</Button>
			{/snippet}
		</DropdownMenuTrigger>
		<DropdownMenuContent align="end">
			<DropdownMenuItem onclick={() => (editingChannel = channel)}>
				<Pencil class="mr-2 h-4 w-4" aria-hidden="true" />
				Edit
			</DropdownMenuItem>
			{#if channel.type !== 'email'}
				<DropdownMenuItem onclick={() => goto(deliveriesHref(channel))}>
					<History class="mr-2 h-4 w-4" aria-hidden="true" />
					View deliveries
				</DropdownMenuItem>
			{/if}
			<DropdownMenuItem onclick={() => handleTest(channel)} disabled={testingId === channel.id}>
				{#if testingId === channel.id}
					<Spinner size="sm" className="mr-2" />
				{:else}
					<TestTube class="mr-2 h-4 w-4" aria-hidden="true" />
				{/if}
				Test
			</DropdownMenuItem>
			<DropdownMenuSeparator />
			<DropdownMenuItem
				onclick={() => {
					channelToDelete = channel;
					deleteOpen = true;
					if (currentOrg) void loadUsage(currentOrg.id);
				}}
				class="text-destructive-text focus:text-destructive-text"
			>
				<Trash2 class="mr-2 h-4 w-4" aria-hidden="true" />
				Delete
			</DropdownMenuItem>
		</DropdownMenuContent>
	</DropdownMenu>
{/snippet}

<div class="space-y-4">
	{#if !canManage}
		<p class="text-sm text-muted-foreground">
			Only organization admins and owners can change destinations.
		</p>
	{/if}

	{#if loadError && !loading && channels.length === 0}
		<!-- The height of the skeletons it replaces, so what is under it does not jump. -->
		<div class="min-h-[70vh]">
			<EmptyState variant="error" title="Could not load destinations" description={loadError}>
				{#snippet actions()}
					<Button variant="outline" onclick={() => currentOrg && notificationChannelsStore.load(currentOrg.id)}>
						Retry
					</Button>
				{/snippet}
			</EmptyState>
		</div>
	{:else if !loading && channels.length === 0}
		<EmptyState
			variant="no-data"
			title="No destinations yet"
			description="Add a destination such as email, webhook, Slack, Telegram or PagerDuty to get notified."
		>
			{#snippet actions()}
				{#if canManage}
					<Button {@attach shortcutKey(PAGE_KEYS.create, 'New channel')} onclick={() => (createOpen = true)} class="gap-2">
						<Plus class="h-4 w-4" aria-hidden="true" />
						Add destination
					</Button>
				{/if}
			{/snippet}
		</EmptyState>
	{:else}
		<ListPanel label="Destinations" count={channels.length} noun={['destination', 'destinations']} {loading}>
			<DataTable
				{columns}
				rows={channels}
				rowKey={(c: NotificationChannel) => c.id}
				{loading}
				mobileRow={asCell(mobileRow)}
				mobileSkeletonClass="h-48"
			/>
		</ListPanel>
		<!-- Below the list: they appear with the data and would push it down. -->
		{#if channels.some((c) => c.secretState === 'reconnect')}
			<p class="text-sm text-muted-foreground">
				Destinations marked Reconnect cannot send: the encryption key changed. Edit them and enter their secrets again.
			</p>
		{/if}
		{#if channels.some((c) => c.secretState === 'plain')}
			<p class="text-sm text-muted-foreground">
				Destinations marked Not encrypted keep their secrets unencrypted in the database. Webhook and PagerDuty
				destinations are always stored this way. Telegram, Pushover, ntfy and Jira Service Management are
				encrypted when the server has an encryption key, from the next time they are saved.
			</p>
		{/if}
	{/if}
</div>

{#if canManage}
	<CreateChannelDialog
		bind:open={createOpen}
		onSuccess={() => {
			createOpen = false;
		}}
	/>

	<CreateChannelDialog
		open={!!editingChannel}
		channel={editingChannel}
		onOpenChange={(open) => {
			if (!open) editingChannel = null;
		}}
		onSuccess={() => {
			editingChannel = null;
		}}
	/>

	<ConfirmDialog
		bind:open={deleteOpen}
		title="Delete destination?"
		description={`Rules that use ${channelToDelete?.name ?? 'this destination'} stop notifying it.`}
		confirmLabel="Delete destination"
		onConfirm={handleDelete}
	>
		<div class="max-h-60 space-y-2 overflow-y-auto text-sm">
			{#if !doomed}
				<p class="text-muted-foreground">
					{usageFailed
						? 'Could not check where it is used. Rules left without a destination fall back to the routing defaults.'
						: 'Checking where it is used...'}
				</p>
			{:else if isUnused(doomed)}
				<p class="text-muted-foreground">No rule or default uses it.</p>
			{:else}
				{#if silencedRules.length > 0}
					<p class="font-medium">
						{plural(silencedRules.length, 'rule')} will stop sending notices, with nothing to fall back to:
					</p>
					<ul class="list-disc pl-5">
						{#each silencedRules as r (r.kind + r.id)}
							<li class="break-words">{RULE_KINDS[r.kind]}: {r.name}</li>
						{/each}
					</ul>
				{/if}
				{#if doomed.openIncidents > 0}
					<p class="text-muted-foreground">
						{plural(doomed.openIncidents, 'open incident')} will no longer send updates here.
					</p>
				{/if}
				{#if orphanedRules.length > 0}
					<p class="font-medium">
						{plural(orphanedRules.length, 'rule')} left without a destination, so the routing defaults apply:
					</p>
					<ul class="list-disc pl-5">
						{#each orphanedRules as r (r.kind + r.id)}
							<li class="break-words">{RULE_KINDS[r.kind]}: {r.name}</li>
						{/each}
					</ul>
				{/if}
				{#if keptRules > 0}
					<p class="text-muted-foreground">
						{plural(keptRules, 'rule')} will still notify {keptRules === 1 ? 'its' : 'their'} other destinations.
					</p>
				{/if}
				{#if emptiedDefaults.length > 0}
					<p>
						No default destination is left for:
						{emptiedDefaults.map((d) => NOTIFICATION_EVENT_LABELS[d.eventType]).join(', ')}.
					</p>
				{/if}
			{/if}
		</div>
	</ConfirmDialog>
{/if}
