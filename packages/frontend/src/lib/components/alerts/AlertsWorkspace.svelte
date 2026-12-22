<script lang="ts">
	import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
	import { tick, untrack } from 'svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import type { ChannelDisplayType, DetectionEvent } from '@logtide/shared';
	import { currentOrganization } from '$lib/stores/organization';
	import { scopeStore, readScopeFromUrl } from '$lib/stores/scope';
	import { toastStore } from '$lib/stores/toast';
	import {
		alertsAPI,
		type AlertRule,
		type AlertHistory,
		type AlertBuilderPrefill,
	} from '$lib/api/alerts';
	import { getRecentDetections } from '$lib/api/siem';
	import { projectsAPI } from '$lib/api/projects';
	import { notificationChannelsAPI } from '$lib/api/notification-channels';
	import { displayTypeOf } from '$lib/components/notification-channels/destination-types';
	import { parseAlertPrefill, stripPrefillParams } from '$lib/components/alerts/alert-model';
	import PageHeader from '$lib/components/app/PageHeader.svelte';
	import MoreActions from '$lib/components/app/MoreActions.svelte';
	import RefreshControl from '$lib/components/app/RefreshControl.svelte';
	import { createAutoRefresh } from '$lib/utils/auto-refresh.svelte';
	import EmptyState from '$lib/components/app/EmptyState.svelte';
	import LoadError from '$lib/components/pipelines/LoadError.svelte';
	import ScopeBar from '$lib/components/app/ScopeBar.svelte';
	import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
	import Button from '$lib/components/ui/button/button.svelte';
	import { Tabs, TabsContent, TabsList, TabsTrigger } from '$lib/components/ui/tabs';
	import DetectionPacksGalleryDialog from '$lib/components/DetectionPacksGalleryDialog.svelte';
	import CreateAlertDialog from '$lib/components/CreateAlertDialog.svelte';
	import EditAlertDialog from '$lib/components/EditAlertDialog.svelte';
	import {
		filterRules,
		matchesText,
		STATE_OPTIONS,
		TYPE_OPTIONS,
	} from '$lib/components/alerts/alert-filters';
	import ListFilters from '$lib/components/app/ListFilters.svelte';
	import ListSearch from '$lib/components/app/ListSearch.svelte';
	import { SelectField } from '$lib/components/ui/select';
	import AlertRulesTable from '$lib/components/alerts/AlertRulesTable.svelte';
	import AlertHistoryTable from '$lib/components/alerts/AlertHistoryTable.svelte';
	import CreateMetricAlertDialog from '$lib/components/alerts/metric/CreateMetricAlertDialog.svelte';
	import CreateSpanAlertDialog from '$lib/components/alerts/span/CreateSpanAlertDialog.svelte';
	import Package from '@lucide/svelte/icons/package';
	import Plus from '@lucide/svelte/icons/plus';

	interface Props {
		lockedProjectId?: string | null;
		embedded?: boolean;
	}

	let { lockedProjectId = null, embedded = false }: Props = $props();

	const HISTORY_PAGE = 50;

	let rules = $state<AlertRule[]>([]);
	let history = $state<AlertHistory[]>([]);
	let historyTotal = $state(0);
	let detections = $state<DetectionEvent[]>([]);
	let historyError = $state(false);
	let detectionsError = $state(false);
	const historyFailed = $derived(historyError || detectionsError);
	let projects = $state<{ id: string; name: string }[]>([]);
	let channels = $state<Record<string, { name: string; type: ChannelDisplayType }>>({});
	let loading = $state(true);
	let loadingMore = $state(false);
	let historyLoading = $state(false);
	let loadError = $state('');
	let loadedOrg = $state<string | null>(null);
	let loadedProject = $state<string | null>(null);
	let loadedRule = $state<string | null>(null);
	let busyIds = $state<string[]>([]);

	let showCreate = $state(false);
	let createPrefill = $state<AlertBuilderPrefill | undefined>(undefined);
	let showEdit = $state(false);
	let ruleToEdit = $state<AlertRule | null>(null);
	let showPacks = $state(false);
	// Metric rules (1.8) open their own dialog for edit and duplicate.
	let showMetric = $state(false);
	let metricRule = $state<AlertRule | null>(null);
	let metricMode = $state<'create' | 'edit'>('edit');

	function openMetric(rule: AlertRule, mode: 'create' | 'edit') {
		metricRule = rule;
		metricMode = mode;
		showMetric = true;
	}
	// Span rules (1.9) open theirs.
	let showSpan = $state(false);
	let spanRule = $state<AlertRule | null>(null);
	let spanMode = $state<'create' | 'edit'>('edit');

	function openSpan(rule: AlertRule | null, mode: 'create' | 'edit') {
		spanRule = rule;
		spanMode = mode;
		showSpan = true;
	}
	let showDelete = $state(false);
	let ruleToDelete = $state<AlertRule | null>(null);

	const orgId = $derived($currentOrganization?.id ?? null);
	// Alert rules are changed by owners and admins; members read them.
	const canManage = $derived(
		$currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin'
	);

	// Scope: the project tab is pinned to its project, the global page follows the scope bar.
	const scopeIds = $derived.by<string[]>(() => {
		if (lockedProjectId) return [lockedProjectId];
		return readScopeFromUrl(page.url).projectIds ?? $scopeStore.projectIds;
	});

	// A create or edit link is cleaned up by the effect below; the scope bar must
	// not rewrite the same URL meanwhile.
	const canonicalScopeUrl = $derived.by(() => {
		const parsed = parseAlertPrefill(page.url);
		return !parsed.open && !parsed.editRuleId;
	});

	function inScope(projectId: string | null | undefined): boolean {
		if (projectId == null) return true;
		return scopeIds.length === 0 || scopeIds.includes(projectId);
	}

	// With exactly one project in scope the server filters history and detections,
	// so a quiet project is not buried under a busy one's newest 50 rows.
	const serverProjectId = $derived(scopeIds.length === 1 ? scopeIds[0] : null);

	// ?tab=history&rule=<id>: the history of one rule. The server filters it, so old triggers are found too.
	const historyRuleId = $derived(page.url.searchParams.get('tab') === 'history' ? page.url.searchParams.get('rule') : null);
	const historyRule = $derived(rules.find((r) => r.id === historyRuleId) ?? null);
	const historyRuleName = $derived(historyRule?.name ?? history.find((h) => h.ruleId === historyRuleId)?.ruleName ?? null);

	function historyHref(rule: AlertRule): string {
		const url = new URL(page.url);
		for (const name of ['q', 'state', 'type']) url.searchParams.delete(name);
		url.searchParams.set('tab', 'history');
		url.searchParams.set('rule', rule.id);
		return `${url.pathname}${url.search}`;
	}

	/** The query of the history, shared by every load. */
	const historyOptions = (pid: string | null, ruleId: string | null) => ({
		limit: HISTORY_PAGE,
		...(pid ? { projectId: pid } : {}),
		...(ruleId ? { ruleId } : {}),
	});

	const visibleRules = $derived(rules.filter((r) => inScope(r.projectId)));
	const visibleHistory = $derived(history.filter((h) => inScope(h.projectId) && (!historyRuleId || h.ruleId === historyRuleId)));
	const visibleDetections = $derived(historyRuleId ? [] : detections.filter((d) => inScope(d.projectId)));
	const projectNames = $derived(Object.fromEntries(projects.map((p) => [p.id, p.name])));
	// Tab, search and filters live in the URL, so a view can be linked to.
	let tab = $state('rules');
	let search = $state('');
	let stateFilter = $state('');
	let typeFilter = $state('');
	$effect(() => {
		const params = page.url.searchParams;
		tab = params.get('tab') === 'history' ? 'history' : 'rules';
		search = params.get('q') ?? '';
		stateFilter = params.get('state') ?? '';
		typeFilter = params.get('type') ?? '';
	});

	function setParam(name: string, value: string) {
		const url = new URL(page.url);
		if (value) url.searchParams.set(name, value);
		else url.searchParams.delete(name);
		void goto(`${url.pathname}${url.search}`, { replaceState: true, keepFocus: true, noScroll: true });
	}

	function chooseTab(value: string) {
		tab = value;
		const url = new URL(page.url);
		// One rule is chosen from its row; the tab itself shows all of them.
		url.searchParams.delete('rule');
		if (value === 'history') url.searchParams.set('tab', value);
		else url.searchParams.delete('tab');
		void goto(`${url.pathname}${url.search}`, { replaceState: true, keepFocus: true, noScroll: true });
	}

	const filtering = $derived(search.trim() !== '' || stateFilter !== '' || typeFilter !== '');
	const shownRules = $derived(
		filterRules(visibleRules, { q: search, state: stateFilter, type: typeFilter })
	);
	const shownHistory = $derived(visibleHistory.filter((h) => matchesText(search, h.ruleName, h.service)));
	const shownDetections = $derived(
		visibleDetections.filter((d) => matchesText(search, d.ruleTitle, d.service))
	);

	function clearFilters() {
		search = stateFilter = typeFilter = '';
		const url = new URL(page.url);
		for (const name of ['q', 'state', 'type']) url.searchParams.delete(name);
		void goto(`${url.pathname}${url.search}`, { replaceState: true, keepFocus: true, noScroll: true });
	}

	let selectedIds = $state<string[]>([]);
	let bulkBusy = $state(false);
	let showBulkDelete = $state(false);
	// A rule that is filtered out is not acted on.
	const chosen = $derived(shownRules.filter((r) => selectedIds.includes(r.id)));
	const countRules = (n: number) => `${n.toLocaleString('en-US')} alert ${n === 1 ? 'rule' : 'rules'}`;

	/** There is no bulk API for alert rules: one call each, and the result says how many worked. */
	async function setEnabled(organizationId: string, targets: AlertRule[], enabled: boolean, undoable = true) {
		bulkBusy = true;
		const done: AlertRule[] = [];
		let failed = 0;
		for (const rule of targets.filter((r) => r.enabled !== enabled)) {
			try {
				const res = await alertsAPI.updateAlertRule(organizationId, rule.id, { enabled });
				patchRow(res.alertRule);
				done.push(res.alertRule);
			} catch {
				failed++;
			}
		}
		bulkBusy = false;
		if (failed > 0) toastStore.error(`${countRules(failed)} could not be changed`);
		const message = `${countRules(done.length)} turned ${enabled ? 'on' : 'off'}`;
		if (undoable && done.length > 0) {
			toastStore.successWithAction(
				message,
				{ label: 'Undo', onClick: () => void setEnabled(organizationId, done, !enabled, false) },
				10_000
			);
		} else {
			toastStore.success(message);
		}
	}

	async function bulkToggle(enabled: boolean) {
		if (!orgId) return;
		const targets = chosen;
		selectedIds = [];
		await setEnabled(orgId, targets, enabled);
	}

	async function bulkDelete() {
		if (!orgId) return;
		const id = orgId;
		const targets = chosen;
		let deleted = 0;
		for (const rule of targets) {
			try {
				await alertsAPI.deleteAlertRule(rule.id, id);
				rules = rules.filter((r) => r.id !== rule.id);
				deleted++;
			} catch {
				// Counted below.
			}
		}
		selectedIds = [];
		if (deleted > 0) toastStore.success(`${countRules(deleted)} deleted`);
		if (deleted < targets.length) {
			toastStore.error(`${countRules(targets.length - deleted)} could not be deleted`);
		}
	}

	// Deep link from the command palette and elsewhere: ?rule=<id>.
	const ruleParam = $derived(page.url.searchParams.get('rule'));
	const highlightRuleId = $derived(
		ruleParam && visibleRules.some((r) => r.id === ruleParam) ? ruleParam : null
	);
	let scrolledTo = '';
	$effect(() => {
		const id = highlightRuleId;
		if (!id || loading || id === scrolledTo) return;
		scrolledTo = id;
		void tick().then(() => {
			const el = document.querySelector(`[data-rule-id="${CSS.escape(id)}"]`);
			const row = el?.closest('tr') ?? el;
			if (row && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'center' });
		});
	});

	const hasMoreHistory = $derived(history.length < historyTotal);

	// Newest request wins: an older organization's response never overwrites a newer one.
	let seq = 0;

	/** A tick (`quiet`) keeps what is on screen: no loading state, and what failed to load stays as it was. */
	async function loadAll(id: string, quiet = false) {
		const mine = ++seq;
		historyLoading = false;
		const pid = serverProjectId;
		const ruleId = historyRuleId;
		if (!quiet) {
			loading = true;
			loadError = '';
		}
		try {
			const [rulesRes, historyRes, detectionsRes, projectsRes, channelsRes] = await Promise.allSettled([
				alertsAPI.getAlertRules(id),
				alertsAPI.getAlertHistory(id, historyOptions(pid, ruleId)),
				getRecentDetections({
					organizationId: id,
					...(pid ? { projectId: pid } : {}),
					category: ['reliability', 'database', 'business', 'hardware'],
					limit: HISTORY_PAGE,
				}),
				projectsAPI.getProjects(id),
				notificationChannelsAPI.list(id),
			]);
			if (mine !== seq) return;
			if (rulesRes.status === 'rejected') {
				if (!quiet) {
					loadError =
						rulesRes.reason instanceof Error ? rulesRes.reason.message : 'Could not load alert rules';
					rules = [];
				}
			} else {
				rules = rulesRes.value.alertRules ?? [];
				loadError = '';
			}
			if (historyRes.status === 'fulfilled') {
				history = historyRes.value.history ?? [];
				historyTotal = historyRes.value.total ?? history.length;
				historyError = false;
			} else if (!quiet) {
				history = [];
				historyTotal = 0;
				historyError = true;
			}
			if (detectionsRes.status === 'fulfilled') {
				detections = detectionsRes.value.detections ?? [];
				detectionsError = false;
			} else if (!quiet) {
				detections = [];
				detectionsError = true;
			}
			if (projectsRes.status === 'fulfilled') projects = projectsRes.value.projects.map((p) => ({ id: p.id, name: p.name }));
			else if (!quiet) projects = [];
			if (channelsRes.status === 'fulfilled') {
				channels = Object.fromEntries(channelsRes.value.map((c) => [c.id, { name: c.name, type: displayTypeOf(c) }]));
			} else if (!quiet) {
				channels = {};
			}
			loadedOrg = id;
			loadedProject = pid;
			loadedRule = ruleId;
		} finally {
			if (mine === seq) loading = false;
		}
	}

	// The scope narrowed to (or away from) one project or one rule: reload what the server filters.
	async function reloadScoped(id: string, pid: string | null, ruleId: string | null) {
		const mine = ++seq;
		loadedProject = pid;
		loadedRule = ruleId;
		historyLoading = true;
		const [historyRes, detectionsRes] = await Promise.allSettled([
			alertsAPI.getAlertHistory(id, historyOptions(pid, ruleId)),
			getRecentDetections({
				organizationId: id,
				...(pid ? { projectId: pid } : {}),
				category: ['reliability', 'database', 'business', 'hardware'],
				limit: HISTORY_PAGE,
			}),
		]);
		if (mine !== seq) return;
		historyLoading = false;
		if (historyRes.status === 'fulfilled') {
			history = historyRes.value.history ?? [];
			historyTotal = historyRes.value.total ?? history.length;
		} else {
			history = [];
			historyTotal = 0;
		}
		detections = detectionsRes.status === 'fulfilled' ? (detectionsRes.value.detections ?? []) : [];
		historyError = historyRes.status === 'rejected';
		detectionsError = detectionsRes.status === 'rejected';
	}

	$effect(() => {
		const pid = serverProjectId;
		const ruleId = historyRuleId;
		const id = orgId;
		if (!id || id !== loadedOrg) return;
		if (pid === untrack(() => loadedProject) && ruleId === untrack(() => loadedRule)) return;
		untrack(() => void reloadScoped(id, pid, ruleId));
	});

	$effect(() => {
		const id = orgId;
		if (!id) {
			seq++;
			rules = [];
			history = [];
			detections = [];
			historyTotal = 0;
			loadedOrg = null;
			return;
		}
		if (id === untrack(() => loadedOrg)) return;
		rules = [];
		history = [];
		detections = [];
		untrack(() => void loadAll(id));
	});

	async function loadMoreHistory() {
		if (!orgId || loadingMore) return;
		const id = orgId;
		const forRule = loadedRule;
		loadingMore = true;
		try {
			const res = await alertsAPI.getAlertHistory(id, {
				...historyOptions(loadedProject, loadedRule),
				offset: history.length,
			});
			if (id !== orgId || forRule !== loadedRule) return;
			history = [...history, ...(res.history ?? [])];
			historyTotal = res.total ?? historyTotal;
		} catch (e) {
			toastStore.error(e instanceof Error ? e.message : 'Could not load more history');
		} finally {
			loadingMore = false;
		}
	}

	// ?create=1&..., legacy ?new=1 and ?edit=<id>: open the dialog, then clean the URL.
	let handledUrl = '';
	$effect(() => {
		const url = page.url;
		const ready = loadedOrg !== null && !loading;
		const key = url.search;
		if (key === handledUrl) return;
		const parsed = parseAlertPrefill(url);
		if (!parsed.open && !parsed.editRuleId) {
			handledUrl = key;
			return;
		}
		// Edit links need the rules; create links can open right away.
		if (!parsed.open && !ready) return;
		// The role is known once the organization is.
		if (!orgId) return;
		handledUrl = key;
		untrack(() => {
			if (!canManage) {
				toastStore.info('Only organization owners and admins can create or change alert rules');
			} else if (parsed.open) {
				createPrefill = lockedProjectId
					? { ...(parsed.prefill ?? {}), projectId: lockedProjectId }
					: parsed.prefill;
				showCreate = true;
			} else if (parsed.editRuleId) {
				const rule = rules.find((r) => r.id === parsed.editRuleId);
				if (rule?.alertType === 'metric') {
					openMetric(rule, 'edit');
				} else if (rule?.alertType === 'span') {
					openSpan(rule, 'edit');
				} else if (rule) {
					ruleToEdit = rule;
					showEdit = true;
				} else {
					toastStore.error('Alert rule not found');
				}
			}
			void goto(stripPrefillParams(url), { replaceState: true, keepFocus: true, noScroll: true });
		});
	});

	function openCreate() {
		createPrefill = lockedProjectId ? { projectId: lockedProjectId } : undefined;
		showCreate = true;
	}

	function duplicate(rule: AlertRule) {
		if (rule.alertType === 'metric') {
			openMetric(rule, 'create');
			return;
		}
		if (rule.alertType === 'span') {
			openSpan(rule, 'create');
			return;
		}
		createPrefill = {
			name: `${rule.name} (copy)`,
			projectId: lockedProjectId ?? rule.projectId,
			service: rule.service,
			levels: rule.level,
			query: rule.query ?? undefined,
			renotifyMinutes: rule.renotifyMinutes ?? null,
			threshold: rule.threshold,
			timeWindow: rule.timeWindow,
			alertType: rule.alertType,
			baselineType: rule.baselineType,
			deviationMultiplier: rule.deviationMultiplier,
			minBaselineValue: rule.minBaselineValue,
			cooldownMinutes: rule.cooldownMinutes,
			sustainedMinutes: rule.sustainedMinutes,
			metadataFilters: rule.metadataFilters,
			channelIds: rule.channelIds,
		};
		showCreate = true;
	}

	function edit(rule: AlertRule) {
		if (rule.alertType === 'metric') {
			openMetric(rule, 'edit');
			return;
		}
		if (rule.alertType === 'span') {
			openSpan(rule, 'edit');
			return;
		}
		ruleToEdit = rule;
		showEdit = true;
	}

	function askDelete(rule: AlertRule) {
		ruleToDelete = rule;
		showDelete = true;
	}

	function patchRow(updated: AlertRule) {
		rules = rules.map((r) => (r.id === updated.id ? { ...r, ...updated } : r));
	}

	async function withBusy(id: string, run: () => Promise<void>) {
		busyIds = [...busyIds, id];
		try {
			await run();
		} finally {
			busyIds = busyIds.filter((b) => b !== id);
		}
	}

	async function toggle(rule: AlertRule) {
		if (!orgId) return;
		const id = orgId;
		await withBusy(rule.id, async () => {
			try {
				const res = await alertsAPI.updateAlertRule(id, rule.id, { enabled: !rule.enabled });
				patchRow(res.alertRule);
				toastStore.success(rule.enabled ? 'Alert turned off' : 'Alert turned on');
			} catch (e) {
				toastStore.error(e instanceof Error ? e.message : 'Could not update the alert');
			}
		});
	}

	async function snooze(rule: AlertRule, untilIso: string) {
		if (!orgId) return;
		const id = orgId;
		await withBusy(rule.id, async () => {
			try {
				const res = await alertsAPI.snoozeAlertRule(id, rule.id, untilIso);
				patchRow(res.alertRule);
				toastStore.success('Alert snoozed');
			} catch (e) {
				toastStore.error(e instanceof Error ? e.message : 'Could not snooze the alert');
			}
		});
	}

	async function unsnooze(rule: AlertRule) {
		if (!orgId) return;
		const id = orgId;
		await withBusy(rule.id, async () => {
			try {
				const res = await alertsAPI.unsnoozeAlertRule(id, rule.id);
				patchRow(res.alertRule);
				toastStore.success('Alert unsnoozed');
			} catch (e) {
				toastStore.error(e instanceof Error ? e.message : 'Could not unsnooze the alert');
			}
		});
	}

	async function confirmDelete() {
		const rule = ruleToDelete;
		if (!rule || !orgId) return;
		try {
			await alertsAPI.deleteAlertRule(rule.id, orgId);
		} catch (e) {
			toastStore.error(e instanceof Error ? e.message : 'Could not delete the alert');
			// Rethrow so the dialog stays open and the row stays in the list.
			throw e;
		}
		rules = rules.filter((r) => r.id !== rule.id);
		toastStore.success('Alert rule deleted');
	}

	function reloadRules() {
		if (orgId) void loadAll(orgId);
	}

	// A press shows the loading state; a tick refreshes quietly. Off unless the user picks an interval.
	const autoRefresh = createAutoRefresh({
		key: 'alerts',
		onRefresh: (reason) => (orgId ? loadAll(orgId, reason === 'auto') : undefined),
		disabled: () => !orgId,
	});

	const projectLabelFor = (id: string | null) => (id ? (projectNames[id] ?? 'this project') : '');
</script>

{#snippet createButton()}
	{#if canManage}
		<Button {@attach shortcutKey(PAGE_KEYS.create, 'New alert rule')} class="gap-2" onclick={openCreate}>
			<Plus class="w-4 h-4" aria-hidden="true" />
			Create alert
		</Button>
	{/if}
{/snippet}

{#snippet body()}
	{#if loadError && !loading}
		<EmptyState variant="error" title="Could not load alert rules" description={loadError}>
			{#snippet actions()}
				<Button variant="outline" size="sm" onclick={reloadRules}>Retry</Button>
			{/snippet}
		</EmptyState>
	{:else}
		<Tabs value={tab} onValueChange={chooseTab} class="space-y-4">
			<TabsList>
				<TabsTrigger value="rules">Rules</TabsTrigger>
				<TabsTrigger value="history">History</TabsTrigger>
			</TabsList>

			<ListFilters>
				<ListSearch
					label="Search alerts"
					placeholder="Search by name or service"
					value={search}
					oninput={(e) => {
						search = e.currentTarget.value;
						setParam('q', search);
					}}
				/>
				{#if tab === 'rules'}
					<SelectField
						aria-label="State"
						class="w-auto max-md:h-11 max-md:w-full"
						value={stateFilter}
						options={STATE_OPTIONS}
						onValueChange={(v) => {
							stateFilter = v;
							setParam('state', v);
						}}
					/>
					<SelectField
						aria-label="Type"
						class="w-auto max-md:h-11 max-md:w-full"
						value={typeFilter}
						options={TYPE_OPTIONS}
						onValueChange={(v) => {
							typeFilter = v;
							setParam('type', v);
						}}
					/>
				{/if}
				{#if filtering}
					<Button variant="ghost" size="sm" onclick={clearFilters}>Clear filters</Button>
				{/if}
			</ListFilters>

			<TabsContent value="rules" class="space-y-4">
				{#if canManage && chosen.length > 0}
					<div
						class="flex flex-wrap items-center gap-2 rounded-md border border-border bg-muted/50 px-3 py-2"
						role="region"
						aria-label="Bulk actions"
					>
						<span class="text-sm" role="status">{chosen.length.toLocaleString('en-US')} selected</span>
						<Button size="sm" variant="outline" disabled={bulkBusy} onclick={() => bulkToggle(true)}>Turn on</Button>
						<Button size="sm" variant="outline" disabled={bulkBusy} onclick={() => bulkToggle(false)}>Turn off</Button>
						<Button size="sm" variant="destructive" disabled={bulkBusy} onclick={() => (showBulkDelete = true)}>Delete</Button>
						<Button size="sm" variant="ghost" onclick={() => (selectedIds = [])}>Clear selection</Button>
					</div>
				{/if}
				<AlertRulesTable
					rules={shownRules}
					selectable={canManage}
					bind:selected={selectedIds}
					{history}
					historyUnknown={historyError}
					{projectNames}
					{channels}
					{historyHref}
					{highlightRuleId}
					{loading}
					{busyIds}
					onToggle={toggle}
					onEdit={edit}
					onDuplicate={duplicate}
					onDelete={askDelete}
					onSnooze={snooze}
					onUnsnooze={unsnooze}
					{canManage}
				>
					{#snippet empty()}
					{#if filtering && visibleRules.length > 0}
						<EmptyState variant="no-results" title="No alerts match these filters">
							{#snippet actions()}
								<Button variant="outline" onclick={clearFilters}>Clear filters</Button>
							{/snippet}
						</EmptyState>
					{:else}
					<EmptyState
						variant="no-data"
						title="No alert rules"
						description={lockedProjectId
							? `Create a rule to be notified when logs or spans in ${projectLabelFor(lockedProjectId)} cross a threshold.`
							: 'Create a rule to be notified when logs or spans cross a threshold or change sharply.'}
					>
						{#snippet actions()}
							{#if canManage}
								<Button onclick={openCreate}>Create alert</Button>
							{/if}
							<Button variant="outline" href="/dashboard/security/rules">Open detection rules</Button>
						{/snippet}
					</EmptyState>
					{/if}
					{/snippet}
				</AlertRulesTable>
			</TabsContent>

			<TabsContent value="history" class="space-y-4">
				{#if historyRuleId}
					<div class="flex flex-wrap items-center gap-2" data-testid="history-of-rule">
						<p class="min-w-0 flex-1 truncate text-sm">
							{#if historyRuleName}
								History of <span class="font-medium">{historyRuleName}</span>
							{:else if loading || historyLoading}
								History of one rule
							{:else}
								This rule no longer exists
							{/if}
						</p>
						{#if canManage && historyRule}
							<Button variant="outline" size="sm" onclick={() => historyRule && edit(historyRule)}>Edit rule</Button>
						{/if}
						<Button variant="ghost" size="sm" onclick={() => chooseTab('history')}>Show all alerts</Button>
					</div>
				{/if}
				{#if historyFailed && !loading}
					<LoadError message={historyError ? 'Could not load alert history' : 'Could not load detections'} onRetry={reloadRules} />
				{/if}
				{#if !historyFailed || loading || shownHistory.length + shownDetections.length > 0}
					<AlertHistoryTable
						alerts={shownHistory}
						detections={shownDetections}
						{rules}
						{projectNames}
						loading={loading || historyLoading}
						hasMore={hasMoreHistory && !loadingMore}
						onLoadMore={loadMoreHistory}
					>
						{#snippet empty()}
							<EmptyState
								variant={filtering ? 'no-results' : 'no-data'}
								title={filtering ? 'No alerts match this search' : historyRuleId ? 'This rule has not triggered yet' : 'No alerts yet'}
							/>
						{/snippet}
					</AlertHistoryTable>
				{/if}
			</TabsContent>
		</Tabs>
	{/if}
{/snippet}

{#if embedded}
	<div class="space-y-4" data-testid="alerts-workspace-embedded">
		<div class="flex flex-wrap items-center justify-between gap-3">
			<p class="text-sm text-muted-foreground">
				Detection rules live in
				<a href="/dashboard/security/rules" class="underline underline-offset-2">Security &gt; Rules</a>.
			</p>
			<div class="flex items-center gap-2">
				<RefreshControl refresh={autoRefresh} busy={loading} />
				{@render createButton()}
			</div>
		</div>
		{@render body()}
	</div>
{:else}
	<PageHeader
		title="Alerts"
		description="Get notified when logs, metrics or spans cross a threshold or change sharply."
		appliesTo="organization"
	>
		{#snippet actions()}
			<ScopeBar mode="multi" {projects} showTime={false} canonicalUrl={canonicalScopeUrl} />
			<RefreshControl refresh={autoRefresh} busy={loading} />
			{@render createButton()}
			<MoreActions actions={[{ label: 'Detection packs', icon: Package, onSelect: () => (showPacks = true) }]} />
		{/snippet}
	</PageHeader>
	<div class="space-y-4">
		{@render body()}
	</div>
{/if}

{#if orgId}
	<DetectionPacksGalleryDialog
		bind:open={showPacks}
		organizationId={orgId}
		categories={['reliability', 'database', 'business', 'hardware']}
		{canManage}
	/>
	<CreateAlertDialog
		bind:open={showCreate}
		organizationId={orgId}
		projectId={lockedProjectId}
		initialValues={createPrefill}
		{projects}
		onChooseSpan={() => {
			showCreate = false;
			openSpan(null, 'create');
		}}
		onSuccess={reloadRules}
	/>
	<EditAlertDialog
		bind:open={showEdit}
		organizationId={orgId}
		alert={ruleToEdit}
		{projects}
		onSuccess={reloadRules}
	/>
	<CreateMetricAlertDialog
		bind:open={showMetric}
		organizationId={orgId}
		rule={metricRule}
		mode={metricMode}
		onSaved={reloadRules}
	/>
	<CreateSpanAlertDialog
		bind:open={showSpan}
		organizationId={orgId}
		projectId={lockedProjectId}
		{projects}
		rule={spanRule}
		mode={spanMode}
		onSaved={reloadRules}
	/>
{/if}

<ConfirmDialog
	bind:open={showBulkDelete}
	title="Delete alert rules"
	description={`This permanently deletes ${countRules(chosen.length)} and stops their notifications. Past alerts stay in History.`}
	confirmLabel="Delete"
	onConfirm={bulkDelete}
/>

<ConfirmDialog
	bind:open={showDelete}
	title="Delete alert rule"
	description={ruleToDelete
		? `This permanently deletes "${ruleToDelete.name}" and stops its notifications. Past alerts stay in History.`
		: undefined}
	confirmLabel="Delete"
	onConfirm={confirmDelete}
/>
