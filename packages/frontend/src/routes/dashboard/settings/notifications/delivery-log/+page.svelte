<script lang="ts">
	import { onMount, onDestroy } from 'svelte';
	import { SelectField } from '$lib/components/ui/select';
	import RefreshControl from '$lib/components/app/RefreshControl.svelte';
	import { createAutoRefresh } from '$lib/utils/auto-refresh.svelte';
	import type { Snippet } from 'svelte';
	import { browser } from '$app/environment';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { untrack } from 'svelte';
	import DeliveryDetailDialog from '$lib/components/notification-channels/DeliveryDetailDialog.svelte';
	import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
	import { authStore } from '$lib/stores/auth';
	import { organizationStore } from '$lib/stores/organization';
	import { notificationChannelsStore } from '$lib/stores/notification-channels';
	import { webhookDeliveriesStore } from '$lib/stores/webhook-deliveries';
	import { toastStore } from '$lib/stores/toast';
	import { stateTone } from '$lib/utils/severity';
	import Button from '$lib/components/ui/button/button.svelte';
	import PageHeader from '$lib/components/app/PageHeader.svelte';
	import EmptyState from '$lib/components/app/EmptyState.svelte';
	import ListPanel from '$lib/components/app/ListPanel.svelte';
	import ListFilters from '$lib/components/app/ListFilters.svelte';
	import DataTable from '$lib/components/app/DataTable.svelte';
	import Pagination from '$lib/components/app/Pagination.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import type { DataTableColumn } from '$lib/components/app/data-table';
	import type {
		OrganizationWithRole,
		WebhookDelivery,
		WebhookDeliveryStatus,
	} from '@logtide/shared';
	import { canManageMembers } from '@logtide/shared';
	import RotateCcw from '@lucide/svelte/icons/rotate-ccw';

	const STATUS_OPTIONS: { value: WebhookDeliveryStatus | ''; label: string }[] = [
		{ value: '', label: 'All' },
		{ value: 'pending', label: 'Pending' },
		{ value: 'delivered', label: 'Delivered' },
		{ value: 'failed', label: 'Retrying' },
		{ value: 'dead', label: 'Gave up' },
	];

	// A failed row still has a retry queued, so it reads as retrying, not as an error.
	const STATUS_VIEW: Record<WebhookDeliveryStatus, { label: string; tone: string }> = {
		pending: { label: 'Pending', tone: 'pending' },
		delivered: { label: 'Delivered', tone: 'ok' },
		failed: { label: 'Retrying', tone: 'pending' },
		dead: { label: 'Gave up', tone: 'failed' },
	};

	let token: string | null = null;
	let currentOrg = $state<OrganizationWithRole | null>(null);
	let lastLoadedOrgId = $state<string | null>(null);

	let storeState = $state({
		deliveries: [] as WebhookDelivery[],
		loading: false,
		error: null as string | null,
		statusFilter: '' as WebhookDeliveryStatus | '',
		page: 1,
		pageSize: 50,
		hasMore: false,
	});
	let channelNames = $state<Record<string, string>>({});
	let statusFilter = $state<WebhookDeliveryStatus | ''>('');
	let destination = $state('');
	let pageNumber = $state(1);
	let detailId = $state<string | null>(null);
	let resendOpen = $state(false);
	let resendTarget = $state<WebhookDelivery | null>(null);
	// Email is not in the log, so it is not offered as a filter.
	let destinations = $state<{ value: string; label: string }[]>([]);
	let replayingId = $state<string | null>(null);

	const unsubAuthStore = authStore.subscribe((state) => {
		token = state.token;
	});
	const unsubOrgStore = organizationStore.subscribe((state) => {
		currentOrg = state.currentOrganization;
	});
	const unsubDeliveries = webhookDeliveriesStore.subscribe((state) => {
		storeState = state;
	});
	const unsubChannels = notificationChannelsStore.subscribe((state) => {
		channelNames = Object.fromEntries(state.channels.map((c) => [c.id, c.name]));
		destinations = state.channels.filter((c) => c.type !== 'email').map((c) => ({ value: c.id, label: c.name }));
	});

	onDestroy(() => {
		unsubAuthStore();
		unsubOrgStore();
		unsubDeliveries();
		unsubChannels();
	});

	onMount(() => {
		if (!token) {
			goto('/login');
		}
	});

	let canManage = $derived(currentOrg ? canManageMembers(currentOrg.role) : false);

	// The URL holds the view, so reload, back and links from a destination keep it.
	$effect(() => {
		const params = page.url.searchParams;
		const status = params.get('status') ?? '';
		statusFilter = STATUS_OPTIONS.some((o) => o.value === status) ? (status as WebhookDeliveryStatus | '') : '';
		destination = params.get('destination') ?? '';
		pageNumber = Math.max(1, Number.parseInt(params.get('page') ?? '1', 10) || 1);
	});

	$effect(() => {
		if (!browser || !currentOrg) return;
		const orgId = currentOrg.id;
		void [statusFilter, destination, pageNumber];
		untrack(() => {
			if (orgId !== lastLoadedOrgId) {
				lastLoadedOrgId = orgId;
				void notificationChannelsStore.load(orgId);
			}
			void reload();
		});
	});

	function reload(silent = false): Promise<void> {
		if (!currentOrg) return Promise.resolve();
		return webhookDeliveriesStore.load(currentOrg.id, statusFilter || undefined, pageNumber, {
			silent,
			channelId: destination,
		});
	}

	const autoRefresh = createAutoRefresh({
		key: 'delivery-log',
		onRefresh: (reason) => reload(reason === 'auto'),
		disabled: () => !currentOrg,
	});

	function navigate(next: { status?: WebhookDeliveryStatus | ''; destination?: string; page?: number }) {
		statusFilter = next.status ?? statusFilter;
		destination = next.destination ?? destination;
		pageNumber = next.page ?? 1;
		const params = new URLSearchParams();
		if (statusFilter) params.set('status', statusFilter);
		if (destination) params.set('destination', destination);
		if (pageNumber > 1) params.set('page', String(pageNumber));
		const query = params.toString();
		void goto(`${page.url.pathname}${query ? `?${query}` : ''}`, { replaceState: true, keepFocus: true, noScroll: true });
	}

	const destinationOptions = $derived([
		{ value: '', label: 'All destinations' },
		...destinations,
		...(destination && !destinations.some((d) => d.value === destination)
			? [{ value: destination, label: 'Deleted destination' }]
			: []),
	]);

	async function handleReplay(delivery: WebhookDelivery) {
		if (!currentOrg || replayingId) return;
		replayingId = delivery.id;
		try {
			await webhookDeliveriesStore.replay(currentOrg.id, delivery.id);
			toastStore.success('Delivery queued to be sent again');
		} catch (e) {
			toastStore.error(e instanceof Error ? e.message : 'Could not send the delivery again');
		} finally {
			replayingId = null;
		}
	}

	function askResend(delivery: WebhookDelivery) {
		resendTarget = delivery;
		resendOpen = true;
	}

	// Webhook URLs embed Slack and Discord tokens, so only the host is ever shown.
	function hostOf(url: string): string {
		try {
			return new URL(url).host;
		} catch {
			return 'Unknown host';
		}
	}

	function destinationName(delivery: WebhookDelivery): string | null {
		const id = (delivery.metadata as Record<string, unknown> | null)?.channelId;
		return typeof id === 'string' ? (channelNames[id] ?? null) : null;
	}

	const asCell = (cell: unknown) => cell as Snippet<[WebhookDelivery]>;

	const columns: DataTableColumn<WebhookDelivery>[] = [
		// The destination takes what is left and truncates; the event and the attempts sit inside
		// their neighbours, so the table fits beside the settings menu.
		{ key: 'destination', header: 'Destination', class: 'w-full max-w-0', cell: asCell(destinationCell) },
		{ key: 'status', header: 'Status', class: 'whitespace-nowrap', cell: asCell(statusCell) },
		{ key: 'created', header: 'Created', cell: asCell(createdCell) },
		{ key: 'actions', header: '', class: 'whitespace-nowrap text-right', cell: asCell(actionsCell) },
	];

	// Total is only known as far as the next page, which is all Pagination needs.
	let total = $derived(
		(storeState.page - 1) * storeState.pageSize +
			storeState.deliveries.length +
			(storeState.hasMore ? 1 : 0)
	);
</script>

{#snippet destinationCell(d: WebhookDelivery)}
	{@const name = destinationName(d)}
	<div class="min-w-0">
		{#if name}<div class="truncate text-sm font-medium" title={name}>{name}</div>{/if}
		<div class="truncate font-mono text-xs text-muted-foreground">{hostOf(d.url)}</div>
		<div class="truncate font-mono text-xs">{d.eventType}</div>
		{#if d.lastError && d.status !== 'delivered'}
			<div class="mt-0.5 truncate text-xs text-destructive-text" title={d.lastError}>
				{d.lastError}
			</div>
		{/if}
	</div>
{/snippet}

{#snippet statusCell(d: WebhookDelivery)}
	{@const view = STATUS_VIEW[d.status] ?? { label: d.status, tone: d.status }}
	<span
		class="inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium {stateTone(view.tone).badge}"
	>
		{view.label}
	</span>
	<div class="mt-1 text-xs tabular-nums text-muted-foreground">
		{d.attemptCount.toLocaleString('en-US')}/{d.maxAttempts.toLocaleString('en-US')} attempts
	</div>
{/snippet}

{#snippet createdCell(d: WebhookDelivery)}
	<span class="text-sm text-muted-foreground"><Timestamp value={d.createdAt} precision="second" /></span>
{/snippet}

{#snippet actionsCell(d: WebhookDelivery)}
	<div class="flex justify-end gap-2">
		<Button variant="ghost" size="sm" onclick={() => (detailId = d.id)}>Details</Button>
		{#if d.status === 'dead' && canManage}
			<Button variant="outline" size="sm" disabled={replayingId === d.id} onclick={() => askResend(d)}>
				<RotateCcw class="mr-1 h-3.5 w-3.5" aria-hidden="true" />
				Retry
			</Button>
		{:else if d.status === 'delivered' && canManage}
			<Button variant="outline" size="sm" disabled={replayingId === d.id} onclick={() => askResend(d)}>
				<RotateCcw class="mr-1 h-3.5 w-3.5" aria-hidden="true" />
				Send again
			</Button>
		{/if}
	</div>
{/snippet}

{#snippet mobileRow(d: WebhookDelivery)}
	<div class="space-y-2">
		<div class="flex items-start justify-between gap-2">
			<div class="min-w-0 flex-1">{@render destinationCell(d)}</div>
			<div class="shrink-0 text-right">{@render statusCell(d)}</div>
		</div>
		<div class="flex flex-wrap items-center justify-between gap-2">
			{@render createdCell(d)}
			{@render actionsCell(d)}
		</div>
	</div>
{/snippet}

<svelte:head>
	<title>Delivery log - LogTide</title>
</svelte:head>

<div class="space-y-6">
	<PageHeader
		title="Delivery log"
		description="Webhook, Slack, PagerDuty, Jira Service Management, Telegram, Pushover and ntfy messages LogTide queued, with their attempts. Email, in-app notifications and destination tests are not recorded here."
		appliesTo="organization"
	>
		{#snippet actions()}
			<RefreshControl refresh={autoRefresh} busy={storeState.loading} disabled={!currentOrg} />
		{/snippet}
	</PageHeader>

	<ListFilters>
		<SelectField
			aria-label="Filter by destination"
			class="w-56 max-md:h-11 max-md:w-full"
			value={destination}
			options={destinationOptions}
			onValueChange={(v) => navigate({ destination: v })}
		/>
		<SelectField
			aria-label="Filter by status"
			class="w-40 max-md:h-11 max-md:w-full"
			value={statusFilter}
			options={STATUS_OPTIONS}
			onValueChange={(v) => navigate({ status: v as WebhookDeliveryStatus | '' })}
		/>
	</ListFilters>

	{#if storeState.error && storeState.deliveries.length === 0 && !storeState.loading}
		<EmptyState variant="error" title="Could not load the delivery log" description={storeState.error}>
			{#snippet actions()}
				<Button variant="outline" size="sm" onclick={() => reload()}>Retry</Button>
			{/snippet}
		</EmptyState>
	{:else}
		<ListPanel label="Deliveries" noun={['delivery', 'deliveries']} loading={storeState.loading}>
		<DataTable
			{columns}
			rows={storeState.deliveries}
			rowKey={(d) => d.id}
			loading={storeState.loading}
			onRowClick={(d) => (detailId = d.id)}
			mobileRow={asCell(mobileRow)}
			mobileSkeletonClass="h-32"
		>
			{#snippet empty()}
				<EmptyState
					variant="no-results"
					title={statusFilter || destination || pageNumber > 1 ? 'No matching deliveries' : 'No deliveries yet'}
					description="Messages LogTide sends to webhook, chat and on-call destinations show up here. Email does not."
				/>
			{/snippet}
		</DataTable>
		{#snippet footer()}
			<Pagination
				page={storeState.page}
				pageSize={storeState.pageSize}
				{total}
				onPageChange={(p) => navigate({ page: p })}
			/>
		{/snippet}
		</ListPanel>
	{/if}
</div>

<DeliveryDetailDialog bind:deliveryId={detailId} {channelNames} />

<ConfirmDialog
	bind:open={resendOpen}
	title="Send this message again?"
	description={`It goes to ${(resendTarget && destinationName(resendTarget)) ?? 'the same destination'} as it was first written, even if the event has since changed or been resolved. Whoever receives it may be notified or paged again.`}
	confirmLabel="Send again"
	destructive={false}
	onConfirm={() => (resendTarget ? handleReplay(resendTarget) : undefined)}
/>
