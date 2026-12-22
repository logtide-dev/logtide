<script lang="ts">
	import ListKeys from '$lib/components/app/ListKeys.svelte';
	import { onMount, onDestroy } from 'svelte';
	import { SelectField } from '$lib/components/ui/select';
	import { browser } from '$app/environment';
	import { goto } from '$app/navigation';
	import { authStore } from '$lib/stores/auth';
	import { organizationStore } from '$lib/stores/organization';
	import {
		getAuditLog,
		getAuditLogActions,
		exportAuditLogCsv,
		type AuditLogEntry,
		type AuditCategory,
		type AuditActorType,
		type AuditOutcome,
	} from '$lib/api/audit-log';
	import {
		Card,
		CardContent,
		CardHeader,
		CardTitle,
	} from '$lib/components/ui/card';
	import {
		Table,
		TableBody,
		TableCell,
		TableHead,
		TableHeader,
		TableRow,
	} from '$lib/components/ui/table';
	import { Button } from '$lib/components/ui/button';
	import Spinner from '$lib/components/Spinner.svelte';
	import PageHeader from '$lib/components/app/PageHeader.svelte';
	import EmptyState from '$lib/components/app/EmptyState.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import TimeRangePicker from '$lib/components/TimeRangePicker.svelte';
	import { DEFAULT_RANGE, resolveRange, type TimeRangeValue } from '$lib/stores/scope-url';
	import type { OrganizationWithRole } from '@logtide/shared';
	import { canManageMembers } from '@logtide/shared';
	import ClipboardList from '@lucide/svelte/icons/clipboard-list';
	import ChevronLeft from '@lucide/svelte/icons/chevron-left';
	import ChevronRight from '@lucide/svelte/icons/chevron-right';
	import ChevronDown from '@lucide/svelte/icons/chevron-down';
	import RefreshControl from '$lib/components/app/RefreshControl.svelte';
	import { createAutoRefresh } from '$lib/utils/auto-refresh.svelte';
	import Download from '@lucide/svelte/icons/download';

	const CATEGORIES: { value: AuditCategory; label: string; color: string }[] = [
		{
			value: 'log_access',
			label: 'Log access',
			color: 'bg-info/15 text-info-text',
		},
		{
			value: 'config_change',
			label: 'Config change',
			color: 'bg-warning/15 text-warning-text',
		},
		{
			value: 'user_management',
			label: 'User management',
			color: 'bg-purple-100 text-purple-800 dark:bg-purple-900 dark:text-purple-200',
		},
		{
			value: 'data_modification',
			label: 'Data modification',
			color: 'bg-destructive/15 text-destructive-text',
		},
	];

	let token: string | null = null;
	let listEl = $state<HTMLElement | null>(null);
	let currentOrg = $state<OrganizationWithRole | null>(null);

	let entries = $state<AuditLogEntry[]>([]);
	let total = $state(0);
	let loading = $state(true);
	let error = $state('');
	let availableActions = $state<string[]>([]);
	let lastLoadedOrgId = $state<string | null>(null);
	let expandedId = $state<string | null>(null);
	let exporting = $state(false);

	// Filters
	let categoryFilter = $state<AuditCategory | ''>('');
	let actionFilter = $state('');
	let actorTypeFilter = $state<AuditActorType | ''>('');
	let outcomeFilter = $state<AuditOutcome | ''>('');
	let fromFilter = $state('');
	let toFilter = $state('');
	// The picker is controlled; no range is applied until the user picks one.
	let rangeValue = $state<TimeRangeValue>(DEFAULT_RANGE);

	function handleRangeChange(next: TimeRangeValue) {
		rangeValue = next;
		const { from, to } = resolveRange(next);
		fromFilter = from.toISOString();
		toFilter = to.toISOString();
		applyFilters();
	}

	// Pagination
	let currentPage = $state(1);
	const pageSize = 50;

	const unsubAuthStore = authStore.subscribe((state) => {
		token = state.token;
	});

	const unsubOrgStore = organizationStore.subscribe((state) => {
		currentOrg = state.currentOrganization;
	});

	onDestroy(() => {
		unsubAuthStore();
		unsubOrgStore();
	});

	onMount(() => {
		if (!token) {
			goto('/login');
			return;
		}
	});

	let canManage = $derived(currentOrg ? canManageMembers(currentOrg.role) : false);

	$effect(() => {
		if (browser && currentOrg && canManage && currentOrg.id !== lastLoadedOrgId) {
			lastLoadedOrgId = currentOrg.id;
			currentPage = 1;
			void loadEntries();
			void loadActions();
		}
	});

	// A background reload (the auto-refresh tick) keeps the rows on screen and stays quiet on errors.
	let loadSequence = 0;

	async function loadEntries(background = false) {
		if (!currentOrg || (background && loading)) return;
		const current = ++loadSequence;
		if (!background) {
			loading = true;
			error = '';
		}
		try {
			const result = await getAuditLog({
				organizationId: currentOrg.id,
				category: categoryFilter || undefined,
				action: actionFilter || undefined,
				actorType: actorTypeFilter || undefined,
				outcome: outcomeFilter || undefined,
				from: fromFilter || undefined,
				to: toFilter || undefined,
				limit: pageSize,
				offset: (currentPage - 1) * pageSize,
			});
			if (current !== loadSequence) return;
			error = '';
			entries = result.entries;
			total = result.total;
		} catch (e) {
			if (current !== loadSequence) return;
			if (!background) error = e instanceof Error ? e.message : 'Could not load audit log';
		} finally {
			if (current === loadSequence) loading = false;
		}
	}

	const autoRefresh = createAutoRefresh({
		key: 'audit-log',
		onRefresh: (reason) => loadEntries(reason === 'auto'),
		disabled: () => !canManage || !currentOrg,
	});

	async function loadActions() {
		if (!currentOrg) return;
		try {
			availableActions = await getAuditLogActions(currentOrg.id);
		} catch {
			// Not critical
		}
	}

	function applyFilters() {
		currentPage = 1;
		void loadEntries();
	}

	function clearFilters() {
		categoryFilter = '';
		actionFilter = '';
		actorTypeFilter = '';
		outcomeFilter = '';
		fromFilter = '';
		toFilter = '';
		rangeValue = DEFAULT_RANGE;
		currentPage = 1;
		void loadEntries();
	}

	async function handleExport() {
		if (!currentOrg || exporting) return;
		exporting = true;
		try {
			await exportAuditLogCsv({
				organizationId: currentOrg.id,
				category: categoryFilter || undefined,
				action: actionFilter || undefined,
				actorType: actorTypeFilter || undefined,
				outcome: outcomeFilter || undefined,
				from: fromFilter || undefined,
				to: toFilter || undefined,
			});
		} catch (e) {
			error = e instanceof Error ? e.message : 'Could not export audit log';
		} finally {
			exporting = false;
		}
	}

	function prevPage() {
		if (currentPage > 1) {
			currentPage -= 1;
			void loadEntries();
		}
	}

	function nextPage() {
		if (currentPage < totalPages) {
			currentPage += 1;
			void loadEntries();
		}
	}

	function toggleExpand(id: string) {
		expandedId = expandedId === id ? null : id;
	}

	const totalPages = $derived(Math.max(1, Math.ceil(total / pageSize)));

	function getCategoryInfo(cat: string) {
		return (
			CATEGORIES.find((c) => c.value === cat) ?? {
				label: cat,
				color: 'bg-gray-100 text-gray-800',
			}
		);
	}

	const ACTION_LABELS: Record<string, string> = {
		'org.ownership_transferred': 'Ownership transferred',
		'detector.created': 'Detector created',
		'detector.updated': 'Detector changed',
		'detector.deleted': 'Detector deleted',
		'detector.known_place_changed': 'Known place changed',
		'detector.address_changed': 'Address decision changed',
		'detector.user_erased': 'Stored sign-ins of a user erased',
		'risk.enabled': 'Entity score turned on',
		'risk.disabled': 'Entity score turned off',
		'risk.users_enabled': 'User score turned on',
		'risk.users_disabled': 'User score turned off',
		'risk.reset': 'Entity score reset',
		'risk.group_created': 'Entity group created',
		'risk.group_updated': 'Entity group changed',
		'risk.group_deleted': 'Entity group deleted',
	};

	function formatAction(action: string) {
		return ACTION_LABELS[action] ?? action.replace(/_/g, ' ');
	}

	function describeEntry(entry: AuditLogEntry): string {
		const actor = entry.actor_type === 'apiKey'
			? (entry.actor_id ? `api key ${entry.actor_id.slice(0, 8)}` : 'api key')
			: entry.actor_type === 'system'
			? 'system'
			: (entry.user_email ?? 'unknown user');
		const action = formatAction(entry.action);
		const resource = entry.resource_type ?? '';
		const meta = entry.metadata;

		// Build a human-readable description from action + metadata
		switch (entry.action) {
			case 'create_organization':
				return `${actor} created organization "${meta?.name ?? ''}"`;
			case 'update_organization':
				return `${actor} updated organization settings${meta?.name ? ` (name: "${meta.name}")` : ''}`;
			case 'delete_organization':
				return `${actor} deleted the organization`;
			case 'org.ownership_transferred':
				return `${actor} transferred ownership of the organization`;
			case 'leave_organization':
				return `${actor} left the organization`;
			case 'create_project':
				return `${actor} created project "${meta?.name ?? ''}"`;
			case 'update_project':
				return `${actor} updated project${meta?.name ? ` "${meta.name}"` : ''}${meta?.description !== undefined ? ' description' : ''}`;
			case 'delete_project':
				return `${actor} deleted a project`;
			case 'create_api_key':
				return `${actor} created API key "${meta?.name ?? ''}" (${meta?.type ?? 'write'})`;
			case 'revoke_api_key':
				return `${actor} revoked an API key`;
			case 'update_member_role':
				return `${actor} changed a member's role to ${meta?.role ?? 'unknown'}`;
			case 'remove_member':
				return `${actor} removed a member from the organization`;
			case 'register':
				return `${actor} registered a new account`;
			case 'login':
				return `${actor} logged in`;
			case 'logout':
				return `${actor} logged out`;
			case 'delete_account':
				return `${actor} deleted their account`;
			case 'disable_user':
			case 'enable_user':
				return `${actor} ${entry.action === 'disable_user' ? 'disabled' : 'enabled'} user ${meta?.targetEmail ?? ''}`;
			case 'update_user_role':
				return `${actor} ${meta?.is_admin ? 'promoted' : 'demoted'} user ${meta?.targetEmail ?? ''}`;
			case 'reset_user_password':
				return `${actor} reset password for ${meta?.targetEmail ?? ''}`;
			default:
				return `${actor} performed ${action}${resource ? ` on ${resource}` : ''}`;
		}
	}
</script>

<svelte:head>
	<title>Audit log - LogTide</title>
</svelte:head>

<div class="space-y-6">
	<PageHeader
		title="Audit log"
		appliesTo="organization"
		description="A record of configuration changes, member changes and data access in this organization."
	>
		{#snippet actions()}
			{#if canManage}
				<Button variant="outline" size="sm" onclick={handleExport} disabled={exporting}>
					<Download class="h-4 w-4 mr-1" />
					{exporting ? 'Exporting...' : 'Export CSV'}
				</Button>
				<RefreshControl refresh={autoRefresh} busy={loading} />
			{/if}
		{/snippet}
	</PageHeader>

	{#if !canManage}
		<EmptyState
			variant="error"
			title="Only organization owners and admins can view the audit log"
			description="Ask an owner or admin of this organization if you need access."
		/>
	{:else}
		<!-- Filters -->
		<Card>
			<CardHeader class="pb-3">
				<CardTitle class="text-base">Filters</CardTitle>
			</CardHeader>
			<CardContent>
				<div class="flex flex-wrap items-end gap-3">
					<div class="space-y-1">
						<label for="category-filter" class="text-xs font-medium text-muted-foreground"
							>Category</label
						>
						<SelectField
							id="category-filter"
							class="w-44"
							value={categoryFilter}
							onValueChange={(v) => {
								categoryFilter = v as AuditCategory | '';
								applyFilters();
							}}
							options={[{ value: '', label: 'All categories' }, ...CATEGORIES.map((c) => ({ value: c.value, label: c.label }))]}
						/>
					</div>

					<div class="space-y-1">
						<label for="action-filter" class="text-xs font-medium text-muted-foreground"
							>Action</label
						>
						<SelectField
							id="action-filter"
							class="w-52"
							value={actionFilter}
							onValueChange={(v) => {
								actionFilter = v;
								applyFilters();
							}}
							options={[{ value: '', label: 'All actions' }, ...availableActions.map((a) => ({ value: a, label: formatAction(a) }))]}
						/>
					</div>

					<div class="space-y-1">
						<label for="actor-type-filter" class="text-xs font-medium text-muted-foreground"
							>Actor type</label
						>
						<SelectField
							id="actor-type-filter"
							class="w-36"
							value={actorTypeFilter}
							onValueChange={(v) => {
								actorTypeFilter = v as AuditActorType | '';
								applyFilters();
							}}
							options={[
								{ value: '', label: 'All actors' },
								{ value: 'user', label: 'User' },
								{ value: 'apiKey', label: 'API key' },
								{ value: 'system', label: 'System' },
							]}
						/>
					</div>

					<div class="space-y-1">
						<label for="outcome-filter" class="text-xs font-medium text-muted-foreground"
							>Outcome</label
						>
						<SelectField
							id="outcome-filter"
							class="w-40"
							value={outcomeFilter}
							onValueChange={(v) => {
								outcomeFilter = v as AuditOutcome | '';
								applyFilters();
							}}
							options={[
								{ value: '', label: 'All outcomes' },
								{ value: 'success', label: 'Success' },
								{ value: 'failure', label: 'Failure' },
							]}
						/>
					</div>

					{#if categoryFilter || actionFilter || actorTypeFilter || outcomeFilter || fromFilter || toFilter}
						<Button variant="ghost" size="sm" onclick={clearFilters} class="h-9">
							Clear
						</Button>
					{/if}
				</div>

				<div class="mt-4">
					<TimeRangePicker value={rangeValue} onValueChange={handleRangeChange} />
					{#if !fromFilter && !toFilter}
						<p class="mt-1 text-xs text-muted-foreground">Showing all events. Pick a range to narrow them.</p>
					{/if}
				</div>
			</CardContent>
		</Card>

		<!-- Events table -->
		<Card>
			<CardHeader class="pb-3">
				<CardTitle class="text-base">
					{total} event{total !== 1 ? 's' : ''}
				</CardTitle>
			</CardHeader>
			<CardContent class="p-0">
				{#if loading}
					<div class="flex justify-center py-12">
						<Spinner />
					</div>
				{:else if error}
					<p class="py-8 text-center text-sm text-destructive-text">{error}</p>
				{:else if entries.length === 0}
					<div class="py-12 text-center">
						<ClipboardList class="mx-auto h-10 w-10 text-muted-foreground/40" />
						<p class="mt-3 text-sm text-muted-foreground">No audit events found.</p>
					</div>
				{:else}
					<ListKeys list={listEl} />
					<div bind:this={listEl} class="overflow-x-auto">
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead class="w-[30px]"></TableHead>
									<TableHead>Time</TableHead>
									<TableHead>Actor</TableHead>
									<TableHead class="hidden xl:table-cell">Category</TableHead>
									<TableHead>Action</TableHead>
									<TableHead>Outcome</TableHead>
									<TableHead class="hidden xl:table-cell">IP address</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{#each entries as entry (entry.id)}
									{@const catInfo = getCategoryInfo(entry.category)}
									{@const isExpanded = expandedId === entry.id}
									<TableRow
										data-list-row
										data-list-open
										class="cursor-pointer hover:bg-muted/50"
										role="button"
										tabindex={0}
										onclick={() => toggleExpand(entry.id)}
										onkeydown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleExpand(entry.id); } }}
									>
										<TableCell class="pr-0">
											<ChevronDown
												class="h-4 w-4 text-muted-foreground transition-transform {isExpanded ? '' : '-rotate-90'}"
											/>
										</TableCell>
										<TableCell class="whitespace-nowrap text-xs text-muted-foreground">
											<Timestamp value={entry.time} precision="second" />
										</TableCell>
										<TableCell class="text-sm">
											<div class="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
												{#if entry.actor_type === 'apiKey'}
													<span class="text-muted-foreground">{entry.actor_id ? entry.actor_id.slice(0, 8) + '…' : 'api key'}</span>
													<span class="inline-flex shrink-0 rounded-full px-1.5 py-0.5 text-xs font-medium bg-warning/15 text-warning-text">api key</span>
												{:else if entry.actor_type === 'system'}
													<span class="inline-flex shrink-0 rounded-full px-1.5 py-0.5 text-xs font-medium bg-muted text-muted-foreground">system</span>
												{:else}
													<span class="max-w-[170px] truncate" title={entry.user_email ?? undefined}>{entry.user_email ?? '-'}</span>
												{/if}
											</div>
										</TableCell>
										<TableCell class="hidden xl:table-cell">
											<span
												class="inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium {catInfo.color}"
											>
												{catInfo.label}
											</span>
										</TableCell>
										<TableCell class="whitespace-nowrap font-mono text-sm">
											{formatAction(entry.action)}
										</TableCell>
										<TableCell>
											{#if entry.outcome === 'failure'}
												<span class="inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium bg-destructive/15 text-destructive-text">failure</span>
											{:else}
												<span class="inline-flex whitespace-nowrap rounded-full px-2 py-0.5 text-xs font-medium bg-success/15 text-success-text">success</span>
											{/if}
										</TableCell>
										<TableCell class="hidden whitespace-nowrap font-mono text-xs text-muted-foreground xl:table-cell">
											{entry.ip_address ?? '-'}
										</TableCell>
									</TableRow>
									{#if isExpanded}
										<TableRow class="hover:bg-transparent">
											<TableCell colspan={7} class="p-0">
												<div class="bg-muted/30 mx-6 mb-4 mt-1 rounded-md px-5 py-4">
													<p class="text-sm mb-3">{describeEntry(entry)}</p>
													<div class="grid grid-cols-1 md:grid-cols-2 gap-x-8 gap-y-3 text-sm">
														<div>
															<span class="text-xs font-medium text-muted-foreground">Time</span>
															<p><Timestamp value={entry.time} precision="second" showZone /></p>
														</div>
														<div>
															<span class="text-xs font-medium text-muted-foreground">Category</span>
															<p>{catInfo.label}</p>
														</div>
														<div>
															<span class="text-xs font-medium text-muted-foreground">User</span>
															<p>{entry.user_email ?? '-'}</p>
															{#if entry.user_id}
																<p class="font-mono text-xs text-muted-foreground">{entry.user_id}</p>
															{/if}
														</div>
														{#if entry.resource_type}
															<div>
																<span class="text-xs font-medium text-muted-foreground">Resource type</span>
																<p>{entry.resource_type}</p>
															</div>
														{/if}
														{#if entry.resource_id}
															<div>
																<span class="text-xs font-medium text-muted-foreground">Resource ID</span>
																<p class="font-mono text-xs break-all">{entry.resource_id}</p>
															</div>
														{/if}
														<div>
															<span class="text-xs font-medium text-muted-foreground">IP address</span>
															<p class="font-mono">{entry.ip_address ?? '-'}</p>
														</div>
														{#if entry.user_agent}
															<div class="md:col-span-2">
																<span class="text-xs font-medium text-muted-foreground">User agent</span>
																<p class="text-xs text-muted-foreground break-all">{entry.user_agent}</p>
															</div>
														{/if}
														{#if entry.metadata && Object.keys(entry.metadata).length > 0}
															<div class="md:col-span-2">
																<span class="text-xs font-medium text-muted-foreground">Details</span>
																<div class="mt-1 rounded-md bg-background border p-3">
																	<dl class="space-y-1">
																		{#each Object.entries(entry.metadata) as [key, value]}
																			<div class="flex gap-2 text-sm">
																				<dt class="font-mono text-xs text-muted-foreground shrink-0">{key}:</dt>
																				<dd class="font-mono text-xs break-all">
																					{typeof value === 'object' ? JSON.stringify(value) : String(value)}
																				</dd>
																			</div>
																		{/each}
																	</dl>
																</div>
															</div>
														{/if}
													</div>
												</div>
											</TableCell>
										</TableRow>
									{/if}
								{/each}
							</TableBody>
						</Table>
					</div>
				{/if}
			</CardContent>
		</Card>

		<!-- Pagination -->
		{#if totalPages > 1}
			<div class="flex items-center justify-between">
				<p class="text-sm text-muted-foreground">
					Page {currentPage} of {totalPages} ({total} total)
				</p>
				<div class="flex gap-2">
					<Button variant="outline" size="sm" aria-label="Previous page" disabled={currentPage <= 1} onclick={prevPage}>
						<ChevronLeft class="h-4 w-4" />
					</Button>
					<Button
						variant="outline"
						size="sm"
						aria-label="Next page"
						disabled={currentPage >= totalPages}
						onclick={nextPage}
					>
						<ChevronRight class="h-4 w-4" />
					</Button>
				</div>
			</div>
		{/if}
	{/if}
</div>
