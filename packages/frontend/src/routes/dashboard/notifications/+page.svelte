<script lang="ts">
	import { untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { authStore } from '$lib/stores/auth';
	import { organizationStore } from '$lib/stores/organization';
	import { toastStore } from '$lib/stores/toast';
	import { layoutStore } from '$lib/stores/layout';
	import { NotificationsAPI, type Notification, type NotificationsSeen } from '$lib/api/notifications';
	import { displayPreferences } from '$lib/stores/display-preferences';
	import { NOTIFICATION_TYPE_LABELS, announceChange, groupByDay, onChangeBy, openNotification } from '$lib/utils/notifications';
	import PageHeader from '$lib/components/app/PageHeader.svelte';
	import EmptyState from '$lib/components/app/EmptyState.svelte';
	import Pagination from '$lib/components/app/Pagination.svelte';
	import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
	import ListPanel from '$lib/components/app/ListPanel.svelte';
	import ListFilters from '$lib/components/app/ListFilters.svelte';
	import ListFrame from '$lib/components/app/ListFrame.svelte';
	import MoreActions from '$lib/components/app/MoreActions.svelte';
	import NotificationRow from '$lib/components/notifications/NotificationRow.svelte';
	import { Checkbox } from '$lib/components/ui/checkbox';
	import { Skeleton } from '$lib/components/ui/skeleton';
	import Button from '$lib/components/ui/button/button.svelte';
	import { SelectField } from '$lib/components/ui/select';
	import CheckCheck from '@lucide/svelte/icons/check-check';
	import Trash2 from '@lucide/svelte/icons/trash-2';

	const PAGE_SIZE = 25;
	const TYPE_OPTIONS = [
		{ value: '', label: 'All types' },
		...Object.entries(NOTIFICATION_TYPE_LABELS).map(([value, label]) => ({ value, label })),
	];

	let maxWidthClass = $state('max-w-7xl');
	let containerPadding = $state('px-6 py-8');
	$effect(() => {
		const width = layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v));
		const padding = layoutStore.containerPadding.subscribe((v) => (containerPadding = v));
		return () => {
			width();
			padding();
		};
	});

	let organizationId = $state('');
	let type = $state<Notification['type'] | ''>('');
	let unreadOnly = $state(false);
	let pageNumber = $state(1);
	let items = $state<Notification[]>([]);
	let total = $state(0);
	let unread = $state(0);
	let selected = $state<string[]>([]);
	// What "Mark all as read" and "Delete all" act on: the view as it was loaded, not as the filters are now.
	let loaded = $state<(NotificationsSeen & { unreadOnly?: boolean }) | null>(null);
	let loading = $state(true);
	let error = $state<string | null>(null);
	let busy = $state(false);
	let confirmOpen = $state(false);
	let confirmSelected = $state(false);
	let request = 0;

	const organizations = $derived($organizationStore.organizations);
	const organizationOptions = $derived([
		{ value: '', label: 'All organizations' },
		...organizations.map((o) => ({ value: o.id, label: o.name })),
	]);
	const filtered = $derived(!!organizationId || !!type);
	const days = $derived.by(() => {
		$displayPreferences;
		return groupByDay(items);
	});
	const chosen = $derived(items.filter((n) => selected.includes(n.id)));

	// The URL holds the view, so reload, back and shared links keep it.
	$effect(() => {
		const params = page.url.searchParams;
		organizationId = params.get('org') ?? '';
		const t = params.get('type') ?? '';
		type = t in NOTIFICATION_TYPE_LABELS ? (t as Notification['type']) : '';
		unreadOnly = params.get('unread') === '1';
		pageNumber = Math.max(1, Number.parseInt(params.get('page') ?? '1', 10) || 1);
	});

	$effect(() => {
		void [organizationId, type, unreadOnly, pageNumber, $authStore.token];
		untrack(() => void load());
	});

	$effect(() => onChangeBy('bell', () => void load()));

	const api = () => new NotificationsAPI(() => $authStore.token);
	const filters = () => ({ organizationId: organizationId || undefined, type: type || undefined });

	async function load() {
		if (!$authStore.token) return;
		const mine = ++request;
		loading = true;
		error = null;
		const asked = { ...filters(), unreadOnly: unreadOnly || undefined };
		try {
			const res = await api().getNotifications({
				...asked,
				limit: PAGE_SIZE,
				offset: (pageNumber - 1) * PAGE_SIZE,
			});
			if (mine !== request) return;
			items = res.notifications;
			total = res.total;
			unread = res.matchingUnread;
			selected = selected.filter((id) => items.some((n) => n.id === id));
			loaded = { ...asked, before: res.newest ?? undefined };
			// The last row of a page was deleted: show the one before.
			if (items.length === 0 && total > 0 && pageNumber > 1) navigate({ page: Math.ceil(total / PAGE_SIZE) });
		} catch (e) {
			if (mine !== request) return;
			items = [];
			total = 0;
			loaded = null;
			error = e instanceof Error ? e.message : 'Request failed';
		} finally {
			if (mine === request) loading = false;
		}
	}

	function navigate(next: { org?: string; type?: string; unread?: boolean; page?: number }) {
		organizationId = next.org ?? organizationId;
		type = (next.type ?? type) as Notification['type'] | '';
		unreadOnly = next.unread ?? unreadOnly;
		pageNumber = next.page ?? 1;
		selected = [];
		const params = new URLSearchParams();
		if (organizationId) params.set('org', organizationId);
		if (type) params.set('type', type);
		if (unreadOnly) params.set('unread', '1');
		if (pageNumber > 1) params.set('page', String(pageNumber));
		const query = params.toString();
		void goto(`${page.url.pathname}${query ? `?${query}` : ''}`, { replaceState: true, keepFocus: true, noScroll: true });
	}

	async function change(action: () => Promise<void>, failure: string) {
		busy = true;
		try {
			await action();
			announceChange('page');
			await load();
		} catch {
			toastStore.error(failure);
		} finally {
			busy = false;
		}
	}

	const mark = (list: Notification[], read: boolean) =>
		change(
			() => api().mark(list.map((n) => n.id), read),
			`Failed to mark ${list.length === 1 ? 'notification' : 'notifications'} as ${read ? 'read' : 'unread'}`
		);

	function markAll() {
		if (!loaded) return;
		const { unreadOnly: _view, ...seen } = loaded;
		void change(() => api().markAllAsRead(seen), 'Failed to mark all as read');
	}

	function open(notification: Notification) {
		if (!notification.read) void mark([notification], true);
		openNotification(notification, $organizationStore.currentOrganization?.id);
	}

	async function deleteAll() {
		try {
			if (!loaded) return;
			await api().deleteAllNotifications(loaded);
		} catch (e) {
			toastStore.error('Failed to delete notifications');
			throw e;
		}
		announceChange('page');
		navigate({ page: 1 });
		await load();
		toastStore.success('Notifications deleted');
	}

	async function deleteSelected() {
		try {
			await api().deleteNotifications(chosen.map((n) => n.id));
		} catch (e) {
			toastStore.error('Failed to delete notifications');
			throw e;
		}
		announceChange('page');
		await load();
	}

	function toggle(id: string, on: boolean) {
		selected = on ? [...selected, id] : selected.filter((s) => s !== id);
	}

	const plural = (n: number, kind = '') => `${n.toLocaleString('en-US')} ${kind}notification${n === 1 ? '' : 's'}`;
	const summary = $derived.by(() => {
		if (chosen.length > 0) return `${chosen.length} selected`;
		if (!loaded) return loading ? 'Loading notifications' : 'Notifications';
		if (loaded.unreadOnly) return plural(total, 'unread ');
		return `${plural(total)}, ${unread.toLocaleString('en-US')} unread`;
	});
	const count = $derived(plural(total, loaded?.unreadOnly ? 'unread ' : ''));
</script>

<svelte:head>
	<title>Notifications - LogTide</title>
</svelte:head>

<div class="container mx-auto space-y-4 {containerPadding} {maxWidthClass}">
	<PageHeader title="Notifications" description="Your in-app notifications, newest first." appliesTo="you" />

	<ListFilters>
		<div role="group" aria-label="Which notifications" class="inline-flex h-9 items-center rounded-md bg-muted p-1 text-muted-foreground max-md:h-11 max-md:w-full">
			{#each [{ unread: false, label: 'All' }, { unread: true, label: 'Unread' }] as choice (choice.label)}
				<button
					type="button"
					aria-pressed={unreadOnly === choice.unread}
					class="h-full rounded-sm px-3 text-sm font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-md:flex-1
						{unreadOnly === choice.unread ? 'bg-background text-foreground shadow-sm' : 'hover:text-foreground'}"
					onclick={() => unreadOnly !== choice.unread && navigate({ unread: choice.unread })}
				>
					{choice.label}
				</button>
			{/each}
		</div>
		<SelectField
			aria-label="Filter by type"
			class="w-44 max-md:h-11 max-md:w-full"
			value={type}
			options={TYPE_OPTIONS}
			onValueChange={(v) => navigate({ type: v })}
		/>
		<!-- A link may carry the filter: it must be possible to take it away. -->
		{#if organizations.length > 1 || organizationId}
			<SelectField
				aria-label="Filter by organization"
				class="w-52 max-md:h-11 max-md:w-full"
				value={organizationId}
				options={organizationOptions}
				onValueChange={(v) => navigate({ org: v })}
			/>
		{/if}
	</ListFilters>

	<ListPanel label="Notifications" loading={loading && items.length === 0}>
		{#snippet heading()}
			<div class="flex items-center gap-3 pl-3">
				{#if items.length > 0}
					<Checkbox
						aria-label="Select all on this page"
						checked={chosen.length === items.length}
						indeterminate={chosen.length > 0 && chosen.length < items.length}
						onCheckedChange={(v) => (selected = v === true ? items.map((n) => n.id) : [])}
					/>
				{/if}
				<span class="font-medium tabular-nums" data-testid="list-count">{summary}</span>
			</div>
		{/snippet}
		{#snippet controls()}
			{#if chosen.length > 0}
				<Button
					variant="outline"
					size="sm"
					class="max-md:h-11"
					disabled={busy || chosen.every((n) => n.read)}
					onclick={() => mark(chosen.filter((n) => !n.read), true)}
				>
					Mark as read
				</Button>
				<Button variant="outline" size="sm" class="max-md:h-11" disabled={busy} onclick={() => (confirmSelected = true)}>Delete</Button>
				<Button variant="ghost" size="sm" class="max-md:h-11" onclick={() => (selected = [])}>Clear selection</Button>
			{:else}
				<Button variant="outline" size="sm" class="max-md:h-11" disabled={busy || loading || !loaded || unread === 0} onclick={markAll}>
					<CheckCheck aria-hidden="true" />
					{filtered ? 'Mark matching as read' : 'Mark all as read'}
				</Button>
				<MoreActions
					actions={[
						{
							label: filtered ? 'Delete matching...' : unreadOnly ? 'Delete all unread...' : 'Delete all...',
							icon: Trash2,
							destructive: true,
							disabled: busy || loading || !loaded || total === 0,
							onSelect: () => (confirmOpen = true),
						},
					]}
				/>
			{/if}
		{/snippet}

		{#if loading && items.length === 0}
			<div class="space-y-3 py-1" aria-busy="true">
				{#each Array(5) as _, i (i)}<Skeleton height="3rem" width="100%" />{/each}
			</div>
		{:else if error}
			<EmptyState variant="error" title="Could not load notifications" description={error}>
				{#snippet actions()}
					<Button variant="outline" size="sm" onclick={load}>Retry</Button>
				{/snippet}
			</EmptyState>
		{:else if items.length === 0}
			<EmptyState
				variant={filtered ? 'no-results' : 'no-data'}
				title={filtered ? 'No notifications match these filters' : unreadOnly ? 'You are all caught up' : 'No notifications yet'}
				description={filtered ? undefined : unreadOnly ? 'New notifications will show up here.' : 'Alerts and other events will show up here.'}
			>
				{#snippet actions()}
					{#if filtered}
						<Button variant="outline" size="sm" onclick={() => navigate({ org: '', type: '' })}>Clear filters</Button>
					{/if}
				{/snippet}
			</EmptyState>
		{:else}
			<ListFrame keys>
				{#each days as day (day.day)}
					<section aria-labelledby="day-{day.day}" class="border-b last:border-b-0">
						<h2 id="day-{day.day}" class="border-b bg-muted px-3 py-1.5 text-xs font-medium text-muted-foreground">{day.label}</h2>
						<ul aria-busy={loading}>
							{#each day.items as n (n.id)}
								<NotificationRow
									notification={n}
									showOrganization={organizations.length > 1}
									selected={selected.includes(n.id)}
									onOpen={() => open(n)}
									onMark={(read) => mark([n], read)}
									onDelete={() => change(() => api().deleteNotifications([n.id]), 'Failed to delete notification')}
								>
									{#snippet leading()}
										<Checkbox
											class="ml-3 mt-3"
											aria-label="Select {n.title}"
											checked={selected.includes(n.id)}
											onCheckedChange={(v) => toggle(n.id, v === true)}
										/>
									{/snippet}
								</NotificationRow>
							{/each}
						</ul>
					</section>
				{/each}
			</ListFrame>
		{/if}

		{#snippet footer()}
			{#if !error && items.length > 0}
				<Pagination page={pageNumber} pageSize={PAGE_SIZE} {total} onPageChange={(p) => navigate({ page: p })} />
			{/if}
		{/snippet}
	</ListPanel>
</div>

<ConfirmDialog
	bind:open={confirmOpen}
	title="Delete notifications?"
	description={filtered
		? `The ${count} that match the filters are deleted. Any that arrived since are kept. This cannot be undone.`
		: `All your ${count} are deleted, in all organizations. Any that arrived since are kept. This cannot be undone.`}
	confirmLabel={filtered ? 'Delete matching' : 'Delete all'}
	onConfirm={deleteAll}
/>

<ConfirmDialog
	bind:open={confirmSelected}
	title="Delete the selected notifications?"
	description="{plural(chosen.length)} will be deleted. This cannot be undone."
	confirmLabel="Delete"
	onConfirm={deleteSelected}
/>
