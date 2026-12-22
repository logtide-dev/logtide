<script lang="ts">
	import { untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import { authStore } from '$lib/stores/auth';
	import { organizationStore } from '$lib/stores/organization';
	import { toastStore } from '$lib/stores/toast';
	import { layoutStore } from '$lib/stores/layout';
	import { NotificationsAPI, type Notification, type NotificationDeletion } from '$lib/api/notifications';
	import { NOTIFICATION_TYPE_LABELS, notificationIcon, openNotification } from '$lib/utils/notifications';
	import PageHeader from '$lib/components/app/PageHeader.svelte';
	import EmptyState from '$lib/components/app/EmptyState.svelte';
	import Pagination from '$lib/components/app/Pagination.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
	import Spinner from '$lib/components/Spinner.svelte';
	import Button from '$lib/components/ui/button/button.svelte';
	import { SelectField } from '$lib/components/ui/select';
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
	let pageNumber = $state(1);
	let items = $state<Notification[]>([]);
	let total = $state(0);
	let unreadCount = $state(0);
	// What "Delete all" acts on: the view as it was loaded, not as the filters are now.
	let loaded = $state<NotificationDeletion | null>(null);
	let loading = $state(true);
	let error = $state<string | null>(null);
	let confirmOpen = $state(false);
	let request = 0;

	const organizations = $derived($organizationStore.organizations);
	const organizationOptions = $derived([
		{ value: '', label: 'All organizations' },
		...organizations.map((o) => ({ value: o.id, label: o.name })),
	]);
	const filtered = $derived(!!organizationId || !!type);

	// The URL holds the view, so reload, back and shared links keep it.
	$effect(() => {
		const params = page.url.searchParams;
		organizationId = params.get('org') ?? '';
		const t = params.get('type') ?? '';
		type = t in NOTIFICATION_TYPE_LABELS ? (t as Notification['type']) : '';
		pageNumber = Math.max(1, Number.parseInt(params.get('page') ?? '1', 10) || 1);
	});

	$effect(() => {
		void [organizationId, type, pageNumber, $authStore.token];
		untrack(() => void load());
	});

	const api = () => new NotificationsAPI(() => $authStore.token);
	const filters = () => ({ organizationId: organizationId || undefined, type: type || undefined });

	async function load() {
		if (!$authStore.token) return;
		const mine = ++request;
		loading = true;
		error = null;
		const asked = filters();
		try {
			const res = await api().getNotifications({
				...asked,
				limit: PAGE_SIZE,
				offset: (pageNumber - 1) * PAGE_SIZE,
			});
			if (mine !== request) return;
			items = res.notifications;
			total = res.total;
			unreadCount = res.unreadCount;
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

	function navigate(next: { org?: string; type?: string; page?: number }) {
		organizationId = next.org ?? organizationId;
		type = (next.type ?? type) as Notification['type'] | '';
		pageNumber = next.page ?? 1;
		const params = new URLSearchParams();
		if (organizationId) params.set('org', organizationId);
		if (type) params.set('type', type);
		if (pageNumber > 1) params.set('page', String(pageNumber));
		const query = params.toString();
		void goto(`${page.url.pathname}${query ? `?${query}` : ''}`, { replaceState: true, keepFocus: true, noScroll: true });
	}

	async function change(action: () => Promise<void>, failure: string) {
		try {
			await action();
			await load();
		} catch {
			toastStore.error(failure);
		}
	}

	function open(notification: Notification) {
		if (!notification.read) {
			void change(() => api().markAsRead(notification.id), 'Failed to mark notification as read');
		}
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
		navigate({ page: 1 });
		await load();
		toastStore.success('Notifications deleted');
	}

	const count = $derived(`${total.toLocaleString('en-US')} notification${total === 1 ? '' : 's'}`);
</script>

<svelte:head>
	<title>Notifications - LogTide</title>
</svelte:head>

<div class="container mx-auto space-y-4 {containerPadding} {maxWidthClass}">
	<PageHeader title="All notifications" description="Your in-app notifications, newest first." appliesTo="you">
		{#snippet actions()}
			<div class="flex flex-wrap items-center gap-2">
				<SelectField
					aria-label="Filter by organization"
					class="w-48"
					value={organizationId}
					options={organizationOptions}
					onValueChange={(v) => navigate({ org: v })}
				/>
				<SelectField
					aria-label="Filter by type"
					class="w-40"
					value={type}
					options={TYPE_OPTIONS}
					onValueChange={(v) => navigate({ type: v })}
				/>
				{#if unreadCount > 0}
					<Button
						variant="outline"
						size="sm"
						onclick={() => change(() => api().markAllAsRead(), 'Failed to mark all as read')}
					>
						Mark all as read
					</Button>
				{/if}
				<Button variant="outline" size="sm" disabled={loading || !loaded || total === 0} onclick={() => (confirmOpen = true)}>
					Delete all
				</Button>
			</div>
		{/snippet}
	</PageHeader>

	{#if loading && items.length === 0}
		<div class="flex justify-center py-12"><Spinner /></div>
	{:else if error}
		<EmptyState variant="error" title="Could not load notifications" description={error}>
			{#snippet actions()}
				<Button variant="outline" size="sm" onclick={load}>Retry</Button>
			{/snippet}
		</EmptyState>
	{:else if items.length === 0}
		<EmptyState
			variant={filtered ? 'no-results' : 'no-data'}
			title="No notifications"
			description={filtered ? 'Nothing matches these filters.' : 'Alerts and other events will show up here.'}
		/>
	{:else}
		<ul class="divide-y rounded-md border" aria-busy={loading}>
			{#each items as n (n.id)}
				{@const Icon = notificationIcon(n.type)}
				<li class="flex items-start gap-3 px-4 py-3 {n.read ? '' : 'bg-accent/50'}">
					<Icon class="mt-1 h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
					<button type="button" class="min-w-0 flex-1 text-left" onclick={() => open(n)}>
						<span class="block break-words text-sm font-medium">
							{#if !n.read}<span class="mr-1 text-xs font-semibold text-primary-text">Unread</span>{/if}
							{n.title}
						</span>
						<span class="block break-words text-sm text-muted-foreground">{n.message}</span>
						<span class="mt-1 block text-xs text-muted-foreground">
							{[NOTIFICATION_TYPE_LABELS[n.type] ?? n.type, n.organizationName, n.projectName]
								.filter(Boolean)
								.join(' · ')}
							· <Timestamp value={n.createdAt} precision="minute" />
						</span>
					</button>
					<Button
						variant="ghost"
						size="icon"
						class="h-8 w-8 shrink-0"
						aria-label={`Delete notification: ${n.title}`}
						onclick={() => change(() => api().deleteNotification(n.id), 'Failed to delete notification')}
					>
						<Trash2 class="h-4 w-4" aria-hidden="true" />
					</Button>
				</li>
			{/each}
		</ul>
		<Pagination page={pageNumber} pageSize={PAGE_SIZE} {total} onPageChange={(p) => navigate({ page: p })} />
	{/if}
</div>

<ConfirmDialog
	bind:open={confirmOpen}
	title="Delete notifications?"
	description={filtered
		? `The ${count} that match the filters are deleted. Any that arrived since are kept. This cannot be undone.`
		: `All your ${count} are deleted, in all organizations. Any that arrived since are kept. This cannot be undone.`}
	confirmLabel="Delete all"
	onConfirm={deleteAll}
/>
