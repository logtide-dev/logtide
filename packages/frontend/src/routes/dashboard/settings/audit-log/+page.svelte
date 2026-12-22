<script lang="ts">
	import ListPanel from '$lib/components/app/ListPanel.svelte';
	import DataTable from '$lib/components/app/DataTable.svelte';
	import type { DataTableColumn } from '$lib/components/app/data-table';
	import type { Snippet } from 'svelte';
	import ListFilters from '$lib/components/app/ListFilters.svelte';
	import Pagination from '$lib/components/app/Pagination.svelte';
	import { SkeletonTable } from '$lib/components/ui/skeleton';
	import { onMount, onDestroy } from 'svelte';
	import { actionLabel, actionPhrase, actorOf } from '$lib/components/settings/audit-words';
	import { organizationsAPI } from '$lib/api/organizations';
	import { SvelteMap } from 'svelte/reactivity';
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
	import { Button } from '$lib/components/ui/button';
	import PageHeader from '$lib/components/app/PageHeader.svelte';
	import EmptyState from '$lib/components/app/EmptyState.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import TimeRangePicker from '$lib/components/TimeRangePicker.svelte';
	import { DEFAULT_RANGE, resolveRange, type TimeRangeValue } from '$lib/stores/scope-url';
	import type { OrganizationWithRole } from '@logtide/shared';
	import { canManageMembers } from '@logtide/shared';
	import ClipboardList from '@lucide/svelte/icons/clipboard-list';
	import RefreshControl from '$lib/components/app/RefreshControl.svelte';
	import { createAutoRefresh } from '$lib/utils/auto-refresh.svelte';
	import Download from '@lucide/svelte/icons/download';

	const CATEGORIES: { value: AuditCategory; label: string}[] = [
		{
			value: 'log_access',
			label: 'Log access',
		},
		{
			value: 'config_change',
			label: 'Config change',
		},
		{
			value: 'user_management',
			label: 'User management',
		},
		{
			value: 'data_modification',
			label: 'Data modification',
		},
	];

	let token: string | null = null;
	let currentOrg = $state<OrganizationWithRole | null>(null);

	let entries = $state<AuditLogEntry[]>([]);
	let total = $state(0);
	let loading = $state(true);
	let error = $state('');
	let availableActions = $state<string[]>([]);
	let lastLoadedOrgId = $state<string | null>(null);
	let expandedId = $state<string | null>(null);
	let exporting = $state(false);

	// The people of the organization by id; someone who has left is shown by their email.
	const names = new SvelteMap<string, string>();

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
			void loadNames();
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

	async function loadNames() {
		const id = currentOrg?.id;
		if (!id) return;
		names.clear();
		try {
			const { members } = await organizationsAPI.getOrganizationMembers(id);
			if (currentOrg?.id !== id) return;
			for (const m of members) if (m.user.name) names.set(m.user.id, m.user.name);
		} catch {
			// The emails stay.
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

	function toggleExpand(id: string) {
		expandedId = expandedId === id ? null : id;
	}

	function getCategoryInfo(cat: string) {
		return (
			CATEGORIES.find((c) => c.value === cat) ?? {
				label: cat,
			}
		);
	}

	// Snippets declared in the template are typed loosely by svelte-check.
	const snip = (s: unknown) => s as Snippet<[AuditLogEntry]>;

	const columns: DataTableColumn<AuditLogEntry>[] = [
		{ key: 'event', header: 'Event', main: true, cell: snip(eventCell) },
		{ key: 'time', header: 'When', priority: 1, fold: 'plain', cell: snip(timeCell) },
		{ key: 'ip', header: 'From', priority: 2, cell: snip(ipCell) },
	];
</script>

<svelte:head>
	<title>Audit log - LogTide</title>
</svelte:head>

{#snippet eventCell(entry: AuditLogEntry)}
	{@const actor = actorOf(entry, names)}
	<!-- The button is the keyboard's way to the details; a click anywhere on the row does the same. -->
	<button
		type="button"
		class="block w-full rounded-sm text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
		aria-expanded={expandedId === entry.id}
		onclick={() => toggleExpand(entry.id)}
	>
		<span title={actor.email}>{actor.text}</span>
		{actionPhrase(entry)}
	</button>
	{#if entry.outcome === 'failure'}
		<span class="mt-0.5 inline-flex rounded-full bg-destructive/15 px-2 py-0.5 text-xs font-medium text-destructive-text">Failed</span>
	{/if}
{/snippet}

{#snippet timeCell(entry: AuditLogEntry)}
	<span class="text-xs text-muted-foreground"><Timestamp value={entry.time} precision="second" /></span>
{/snippet}

{#snippet ipCell(entry: AuditLogEntry)}
	<span class="font-mono text-xs text-muted-foreground">{entry.ip_address ?? '-'}</span>
{/snippet}

{#snippet entryDetail(entry: AuditLogEntry)}
	{@const catInfo = getCategoryInfo(entry.category)}
	<div class="bg-muted/30 mx-3 mb-3 mt-1 md:mx-6 md:mb-4 rounded-md px-3 py-3 md:px-5 md:py-4">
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
				<span class="text-xs font-medium text-muted-foreground">Outcome</span>
				<p>{entry.outcome}</p>
			</div>
			<div>
				<span class="text-xs font-medium text-muted-foreground">User</span>
				<p>{entry.user_email ?? '-'}</p>
				{#if entry.user_id}
					<p class="break-all font-mono text-xs text-muted-foreground">{entry.user_id}</p>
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
{/snippet}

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
		<ListFilters>
			<SelectField
				aria-label="Category"
				class="w-36 max-md:h-11 max-md:w-full"
				value={categoryFilter}
				onValueChange={(v) => {
					categoryFilter = v as AuditCategory | '';
					applyFilters();
				}}
				options={[{ value: '', label: 'All categories' }, ...CATEGORIES.map((c) => ({ value: c.value, label: c.label }))]}
			/>
			<SelectField
				aria-label="Action"
				class="w-36 max-md:h-11 max-md:w-full"
				value={actionFilter}
				onValueChange={(v) => {
					actionFilter = v;
					applyFilters();
				}}
				options={[{ value: '', label: 'All actions' }, ...availableActions.map((a) => ({ value: a, label: actionLabel(a) }))]}
			/>
			<SelectField
				aria-label="Actor type"
				class="w-32 max-md:h-11 max-md:w-full"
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
			<SelectField
				aria-label="Outcome"
				class="w-36 max-md:h-11 max-md:w-full"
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
			<TimeRangePicker
				value={rangeValue}
				onValueChange={handleRangeChange}
				label={fromFilter || toFilter ? undefined : 'All time'}
			/>
			{#if categoryFilter || actionFilter || actorTypeFilter || outcomeFilter || fromFilter || toFilter}
				<Button variant="ghost" size="sm" onclick={clearFilters}>Clear</Button>
			{/if}
		</ListFilters>

		<ListPanel
			label="Audit events"
			count={total}
			noun={['event', 'events']}
			{loading}
		>
				{#if loading}
					<SkeletonTable rows={8} columns={3} />
				{:else if error}
					<p class="py-8 text-center text-sm text-destructive-text">{error}</p>
				{:else if entries.length === 0}
					<div class="py-12 text-center">
						<ClipboardList class="mx-auto h-10 w-10 text-muted-foreground/40" />
						<p class="mt-3 text-sm text-muted-foreground">No audit events found.</p>
					</div>
				{:else}
					<DataTable
						label="Audit events"
						{columns}
						rows={entries}
						rowKey={(e: AuditLogEntry) => e.id}
						onRowClick={(e: AuditLogEntry) => toggleExpand(e.id)}
						expanded={(e: AuditLogEntry) => expandedId === e.id}
						detail={snip(entryDetail)}
					/>
				{/if}
			{#snippet footer()}
				<Pagination
					page={currentPage}
					{pageSize}
					{total}
					onPageChange={(p) => {
						currentPage = p;
						void loadEntries();
					}}
				/>
			{/snippet}
		</ListPanel>
	{/if}
</div>
