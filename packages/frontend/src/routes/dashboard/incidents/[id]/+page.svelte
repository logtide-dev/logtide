<script lang="ts">
	import { untrack } from 'svelte';
	import RefreshControl from '$lib/components/app/RefreshControl.svelte';
	import { createAutoRefresh } from '$lib/utils/auto-refresh.svelte';
	import { goto } from '$app/navigation';
	import { page } from '$app/state';
	import type {
		DetectionEvent,
		IncidentComment,
		IncidentDetectionSummary,
		IncidentMuteEffect,
		IncidentHistoryEntry,
		IncidentListItem,
		IncidentStatus,
		IncidentMetricAlertDetail,
		OrganizationMemberWithUser,
	} from '@logtide/shared';
	import { currentOrganization } from '$lib/stores/organization';
	import { siemStore, incidents, lastSseEvent } from '$lib/stores/siem';
	import { layoutStore } from '$lib/stores/layout';
	import { toastStore } from '$lib/stores/toast';
	import { incidentsAPI, type IncidentPatch, type IncidentSourceEvent } from '$lib/api/incidents';
	import { detectionsAPI } from '$lib/api/detections';
	import IncidentFormDialog, { type IncidentFormValues } from '$lib/components/siem/detections/IncidentFormDialog.svelte';
	import IncidentPickerDialog from '$lib/components/siem/detections/IncidentPickerDialog.svelte';
	import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
	import { alertsAPI, type AlertRule } from '$lib/api/alerts';
	import { organizationsAPI } from '$lib/api/organizations';
	import { exportIncidentToPdf } from '$lib/utils/siem';
	import PageHeader from '$lib/components/app/PageHeader.svelte';
	import EmptyState from '$lib/components/app/EmptyState.svelte';
	import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
	import Button from '$lib/components/ui/button/button.svelte';
	import { Skeleton } from '$lib/components/ui/skeleton';
	import IncidentStatusBadge from '$lib/components/siem/incidents/IncidentStatusBadge.svelte';
	import IncidentSourceBadge from '$lib/components/siem/incidents/IncidentSourceBadge.svelte';
	import IncidentSourcePanel from '$lib/components/siem/incidents/IncidentSourcePanel.svelte';
	import IncidentCaseCard from '$lib/components/siem/incidents/IncidentCaseCard.svelte';
	import IncidentStream from '$lib/components/siem/incidents/IncidentStream.svelte';
	import TlpBadge from '$lib/components/siem/incidents/TlpBadge.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import FalsePositiveDialog from '$lib/components/siem/incidents/FalsePositiveDialog.svelte';
	import IncidentDetailActions from '$lib/components/siem/incidents/IncidentDetailActions.svelte';
	import {
		buildPublishToStatusPageUrl,
		isListOfRules,
		isAlertCount,
	} from '$lib/components/siem/incidents/incident-model';
	import Notice from '$lib/components/app/Notice.svelte';
	import GoLink from '$lib/components/app/GoLink.svelte';

	let maxWidthClass = $state('max-w-7xl');
	let containerPadding = $state('px-6 py-8');
	$effect(() => {
		const a = layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v));
		const b = layoutStore.containerPadding.subscribe((v) => (containerPadding = v));
		return () => {
			a();
			b();
		};
	});

	let incident = $state<IncidentListItem | null>(null);
	let detections = $state<DetectionEvent[]>([]);
	let comments = $state<IncidentComment[]>([]);
	let history = $state<IncidentHistoryEntry[]>([]);
	/** Of an incident the risk score opened: the page of the entity it is about. */
	const byScore = $derived(history.find((h) => h.action === 'created' && h.metadata?.reason === 'risk_score')?.metadata);
	const scorePath = $derived.by(() => {
		const path = byScore?.entityPath;
		return typeof path === 'string' && path.startsWith('/dashboard/security/entities/') ? path : null;
	});
	let sourceEvents = $state<IncidentSourceEvent[]>([]);
	let metricAlert = $state<IncidentMetricAlertDetail | null>(null);
	let withheldNames = $state<string[]>([]);
	let members = $state<OrganizationMemberWithUser[]>([]);
	let rule = $state<AlertRule | null>(null);
	let loading = $state(true);
	let notFound = $state(false);
	let loadError = $state('');
	let busy = $state(false);
	let summary = $state.raw<IncidentDetectionSummary | undefined>(undefined);
	/** For members, of an incident about a person: why its detections are not here. */
	let withheld = $state.raw<{ reason: string; count: number } | null>(null);
	let mute = $state.raw<IncidentMuteEffect | null>(null);
	let editOpen = $state(false);
	let mergeOpen = $state(false);
	/** The newer incident that holds the key, when reopening was refused. */
	let conflicting = $state<{ id: string; title: string } | null>(null);
	let falsePositiveOpen = $state(false);

	const orgId = $derived($currentOrganization?.id ?? null);
	// Rule exceptions are rule configuration: owners and admins only.
	const canEditRules = $derived(
		$currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin'
	);
	const incidentId = $derived(page.params.id ?? null);
	// Derived so the realtime effect only reruns when the id itself changes.
	const loadedId = $derived(incident?.id ?? null);
	// Security incidents read their detections apart, a part at a time.
	const holdsDetections = $derived(
		!!incident &&
			!withheld &&
			(incident.source === 'sigma' || (incident.source === 'manual' && (incident.detectionCount ?? 0) > 0))
	);
	// What grouping wrote is told better below.
	const description = $derived.by(() => {
		const text = incident?.description;
		if (!text || isListOfRules(text, summary?.rules.map((r) => r.title) ?? [])) return undefined;
		// Only while the sentence has the numbers, from the trigger on the timeline.
		if (incident?.source === 'alert' && isAlertCount(text) && sourceEvents.some((e) => e.kind === 'alert_trigger')) return undefined;
		return text;
	});

	// Sequence guard: only the newest request may write state.
	let loadSeq = 0;
	let loadedKey = '';
	let membersOrg: string | null = null;

	async function loadMembers(org: string) {
		if (membersOrg === org) return;
		membersOrg = org;
		try {
			members = (await organizationsAPI.getOrganizationMembers(org)).members;
		} catch {
			members = [];
		}
	}

	async function loadRule(org: string, ruleId: string | null) {
		if (!ruleId) {
			rule = null;
			return;
		}
		try {
			rule = (await alertsAPI.getAlertRule(ruleId, org)).alertRule;
		} catch {
			// A deleted rule is expected: the source panel shows its fallback.
			rule = null;
		}
	}

	async function loadIncident(opts: { silent?: boolean } = {}) {
		const org = orgId;
		const id = incidentId;
		if (!org || !id) return;
		const seq = ++loadSeq;
		if (!opts.silent) {
			loading = true;
			notFound = false;
			loadError = '';
		}
		try {
			const [detail] = await Promise.all([incidentsAPI.get(id, org), loadMembers(org)]);
			if (seq !== loadSeq) return;
			incident = detail.incident;
			detections = detail.detections;
			summary = detail.detectionSummary;
			withheld = detail.detectionsWithheld ?? null;
			mute = detail.mute ?? null;
			comments = detail.comments;
			history = detail.history;
			sourceEvents = detail.sourceEvents;
			metricAlert = detail.metricAlert;
			withheldNames = detail.withheldNames ?? [];
			siemStore.seedIncidents([detail.incident]);
			if (!opts.silent && detail.incident.source === 'alert') {
				await loadRule(org, detail.incident.alertRuleId);
			}
		} catch (e) {
			if (seq !== loadSeq) return;
			if (opts.silent) return;
			const status = (e as { status?: number }).status;
			if (status === 404) notFound = true;
			else loadError = e instanceof Error ? e.message : 'Could not load incident';
			incident = null;
		} finally {
			if (seq === loadSeq && !opts.silent) loading = false;
		}
	}

	// The stream keeps the page live; the control adds a manual reload and an optional interval (off).
	const autoRefresh = createAutoRefresh({
		key: 'incident-detail',
		onRefresh: () => loadIncident({ silent: true }),
		disabled: () => !incident,
	});

	// Load when the organization or the route id changes.
	$effect(() => {
		const key = orgId && incidentId ? `${orgId}:${incidentId}` : '';
		if (!key || key === loadedKey) return;
		loadedKey = key;
		untrack(() => {
			incident = null;
			rule = null;
			summary = undefined;
			withheld = null;
			mute = null;
			editOpen = false;
			mergeOpen = false;
			falsePositiveOpen = false;
			conflicting = null;
			void loadIncident();
		});
	});

	// Realtime: this incident only; created events never belong on this page.
	$effect(() => {
		const org = orgId;
		const id = loadedId;
		if (!org || !id) return;
		untrack(() => {
			siemStore.setIncidentMatcher(() => false);
			void siemStore.startRealtimeUpdates(org, { incidentId: id });
		});
		return () => {
			siemStore.setIncidentMatcher(null);
			siemStore.stopRealtimeUpdates();
		};
	});

	// A stream update for this incident merges into the header without a reload.
	$effect(() => {
		const row = $incidents.find((i) => i.id === untrack(() => incident?.id));
		if (!row) return;
		untrack(() => {
			if (!incident) return;
			if (new Date(row.updatedAt).getTime() > new Date(incident.updatedAt).getTime()) {
				incident = { ...incident, ...row };
			}
		});
	});

	// New detections or updates also change the timeline: refresh it silently,
	// once per burst (each detection is its own stream event).
	const REALTIME_RELOAD_DELAY_MS = 1000;
	let lastEvent: unknown = null;
	let realtimeReloadTimer: ReturnType<typeof setTimeout> | null = null;
	$effect(() => {
		const ev = $lastSseEvent;
		if (!ev || ev === lastEvent) return;
		lastEvent = ev;
		if (ev.type !== 'detection_created' && ev.type !== 'incident_updated' && ev.type !== 'skipped') return;
		if (realtimeReloadTimer) clearTimeout(realtimeReloadTimer);
		realtimeReloadTimer = setTimeout(() => {
			realtimeReloadTimer = null;
			void loadIncident({ silent: true });
		}, REALTIME_RELOAD_DELAY_MS);
	});
	$effect(() => () => {
		if (realtimeReloadTimer) clearTimeout(realtimeReloadTimer);
	});

	async function apply(patch: IncidentPatch, message: string): Promise<boolean> {
		if (!incident || !orgId || busy) return false;
		busy = true;
		try {
			const updated = await incidentsAPI.update(incident.id, orgId, patch);
			incident = { ...incident, ...updated };
			siemStore.seedIncidents([incident]);
			toastStore.success(message);
			await loadIncident({ silent: true });
			return true;
		} catch (e) {
			const refused = e as { code?: string; body?: { conflictingIncident?: { id: string; title: string } } };
			if (refused.code === 'key_in_use' && refused.body?.conflictingIncident) {
				conflicting = refused.body.conflictingIncident;
				return false;
			}
			toastStore.error(e instanceof Error ? e.message : 'Could not update incident');
			return false;
		} finally {
			busy = false;
		}
	}

	const acknowledge = () => apply({ status: 'investigating' }, 'Incident acknowledged');
	const resolve = () => apply({ status: 'resolved' }, 'Incident resolved');
	const reopen = () => apply({ status: 'open' }, 'Incident reopened');
	// Nothing changes until the dialog is confirmed.
	function falsePositive() {
		falsePositiveOpen = true;
	}

	/** From the case card: the same moves as the buttons. */
	async function changeStatus(status: IncidentStatus) {
		if (status === 'false_positive') falsePositive();
		else if (status === 'open') await reopen();
		else if (status === 'investigating') await acknowledge();
		else await resolve();
	}

	function marked(updated: IncidentListItem, exceptions: number) {
		if (!incident) return;
		incident = { ...incident, ...updated };
		siemStore.seedIncidents([incident]);
		toastStore.success(
			exceptions === 0
				? 'Marked as false positive'
				: `Marked as false positive, ${exceptions} ${exceptions === 1 ? 'exception' : 'exceptions'} added`
		);
		void loadIncident({ silent: true });
	}
	const assign = (userId: string | null) =>
		apply({ assigneeId: userId }, userId ? 'Assignee updated' : 'Assignee removed');

	async function save(values: IncidentFormValues) {
		if (!incident || !orgId) return;
		// Only what changed: a severity sent again would count as set by hand.
		const patch: IncidentPatch = {};
		if (values.title !== incident.title) patch.title = values.title;
		if (values.description !== (incident.description ?? '')) patch.description = values.description;
		if (values.severity && values.severity !== incident.severity) patch.severity = values.severity;
		if (Object.keys(patch).length === 0) return;
		const updated = await incidentsAPI.update(incident.id, orgId, patch);
		incident = { ...incident, ...updated };
		siemStore.seedIncidents([incident]);
		toastStore.success('Incident updated');
		await loadIncident({ silent: true });
	}

	/** The older of the two keeps everything: the analyst lands on it. */
	async function merge(otherId: string) {
		if (!incident || !orgId) return;
		const result = await detectionsAPI.merge(incident.id, orgId, otherId);
		toastStore.success('Incidents merged');
		if (result.incident.id === incident.id) {
			await loadIncident();
		} else {
			await goto(`/dashboard/incidents/${result.incident.id}`);
		}
	}

	async function mergeConflicting() {
		if (!conflicting) return;
		try {
			await merge(conflicting.id);
		} catch (e) {
			toastStore.error(e instanceof Error ? e.message : 'Could not merge the incidents');
			throw e;
		}
		conflicting = null;
	}

	function publish() {
		if (incident) void goto(buildPublishToStatusPageUrl(incident, withheldNames, byScore ? String(byScore.entityType) : null));
	}

	async function exportPdf() {
		if (!incident) return;
		try {
			await exportIncidentToPdf({
				incident: incident as never,
				detections: detections as never,
				comments: comments as never,
				history: history as never,
				withheld,
			});
		} catch (e) {
			toastStore.error(e instanceof Error ? e.message : 'Could not export PDF');
		}
	}

	async function remove() {
		if (!incident || !orgId) return;
		try {
			await incidentsAPI.remove(incident.id, orgId);
		} catch (e) {
			toastStore.error(e instanceof Error ? e.message : 'Could not delete incident');
			throw e;
		}
		siemStore.removeIncident(incident.id);
		toastStore.success('Incident deleted');
		await goto('/dashboard/incidents');
	}

	function caseUpdated(updated: IncidentListItem) {
		// The answer may arrive after the analyst moved to another incident.
		if (!incident || updated.id !== incident.id) return;
		incident = { ...incident, ...updated };
		siemStore.seedIncidents([incident]);
		void loadIncident({ silent: true });
	}

	function commentAdded(comment: IncidentComment) {
		comments = [...comments, comment];
		void loadIncident({ silent: true });
	}
</script>

<svelte:head>
	<title>{incident ? `${incident.title} - LogTide` : 'Incident - LogTide'}</title>
</svelte:head>

<div class="container mx-auto {containerPadding} {maxWidthClass}">
	{#if loading}
		<div class="space-y-4" aria-busy="true" aria-label="Loading incident">
			<Skeleton class="h-4 w-48" />
			<Skeleton class="h-8 w-2/3" />
			<Skeleton class="h-44" />
			<div class="grid gap-6 lg:grid-cols-[minmax(0,1fr)_21rem]">
				<Skeleton class="h-80 lg:order-2" />
				<Skeleton class="h-96" />
			</div>
		</div>
	{:else if notFound}
		<EmptyState
			variant="no-results"
			title="Incident not found"
			description="It may have been deleted, or it belongs to another organization."
		>
			{#snippet actions()}
				<Button variant="outline" href="/dashboard/incidents">Back to incidents</Button>
			{/snippet}
		</EmptyState>
	{:else if loadError}
		<EmptyState variant="error" title="Could not load incident" description={loadError}>
			{#snippet actions()}
				<Button variant="outline" onclick={() => loadIncident()}>Retry</Button>
				<Button variant="outline" href="/dashboard/incidents">Back to incidents</Button>
			{/snippet}
		</EmptyState>
	{:else if incident}
		<PageHeader
			title={incident.title}
			{description}
			breadcrumbs={[{ label: 'Incidents', href: '/dashboard/incidents' }, { label: incident.title }]}
		>
			{#snippet meta()}
				<SeverityBadge kind="severity" value={incident!.severity} />
				<IncidentStatusBadge status={incident!.status} />
				<IncidentSourceBadge source={incident!.source} />
				{#if incident!.tlp}
					<TlpBadge tlp={incident!.tlp} />
				{/if}
			{/snippet}
			{#snippet actions()}
				<RefreshControl refresh={autoRefresh} note="This page updates live" />
				<IncidentDetailActions
					incident={incident!}
					{busy}
					onAcknowledge={acknowledge}
					onResolve={resolve}
					onReopen={reopen}
					onFalsePositive={falsePositive}
					onPublish={publish}
					onExportPdf={exportPdf}
					onDelete={remove}
					onEdit={() => (editOpen = true)}
					onMerge={() => (mergeOpen = true)}
				/>
			{/snippet}
		</PageHeader>

		{#if incident.mergedIntoIncidentId}
			<Notice class="mb-4" text="This incident was merged into another one.">
				{#snippet actions()}
					<Button size="sm" variant="outline" class="h-8 max-md:h-11" href="/dashboard/incidents/{incident!.mergedIntoIncidentId}">Open the incident that holds it now</Button>
				{/snippet}
			</Notice>
		{/if}
		{#if incident.status === 'false_positive' && mute?.until}
			<Notice class="mb-4">
				{mute.silenced.toLocaleString('en-US')}
				{mute.silenced === 1 ? 'detection was' : 'detections were'} silenced since this was marked as false positive.
				{#if new Date(mute.until).getTime() > Date.now()}
					Its {mute.rules === 1 ? 'rule stays' : 'rules stay'} silent for the same addresses, users and hosts until
					<Timestamp value={mute.until} precision="minute" />.
				{:else}
					They are no longer silenced.
				{/if}
			</Notice>
		{/if}

		{#if orgId}
			{#key incident.id}
				<IncidentStream
					{incident}
					organizationId={orgId}
					{holdsDetections}
					{summary}
					{detections}
					{withheld}
					{comments}
					{history}
					{sourceEvents}
					{members}
					onCommentAdded={commentAdded}
					onChanged={() => loadIncident({ silent: true })}
				>
					{#snippet notes()}
						{#if byScore?.entityType === 'user'}
							<!-- Printed pages leave LogTide: the name does not. -->
							<p class="flex flex-wrap items-center gap-x-3 text-sm print:hidden">
								{#if incident!.riskAccount}
									<span class="min-w-0 break-words">Opened by the risk score of the account <strong class="font-medium">{incident!.riskAccount.name}</strong>. Only owners and admins see the name here.</span>
									{#if incident!.riskAccount.path}
										<GoLink href={incident!.riskAccount.path}>See what made the score</GoLink>
									{/if}
								{:else if canEditRules}
									<span>Opened by the risk score of a user account. Its name was deleted with the scores of users.</span>
								{:else}
									<span>Opened by the risk score of a user account. Ask an owner or admin of the organization which one.</span>
								{/if}
							</p>
						{:else if scorePath}
							<p class="flex flex-wrap items-center gap-x-3 text-sm">
								<span>Opened by the risk score.</span>
								<GoLink href={scorePath}>See what made the score</GoLink>
							</p>
						{/if}
						{#if incident!.previousIncidentId}
							<p class="flex flex-wrap items-center gap-x-3 text-sm text-muted-foreground">
								<span>The same attacker had an earlier incident.</span>
								<GoLink href="/dashboard/incidents/{incident!.previousIncidentId}">Open the previous incident</GoLink>
							</p>
						{/if}
					{/snippet}
					{#snippet side()}
						<IncidentCaseCard
							incident={incident!}
							organizationId={orgId!}
							{members}
							{busy}
							onStatus={changeStatus}
							onAssign={assign}
							onUpdated={caseUpdated}
						/>
					{/snippet}
					{#snippet sources()}
						<IncidentSourcePanel incident={incident!} {rule} {metricAlert} />
					{/snippet}
				</IncidentStream>
			{/key}
		{/if}
	{/if}
</div>

{#if orgId && incident}
	<IncidentFormDialog
		bind:open={editOpen}
		heading="Edit incident"
		submitLabel="Save changes"
		initial={{ title: incident.title, description: incident.description ?? '', severity: incident.severity }}
		onSubmit={save}
	/>
	<IncidentPickerDialog
		bind:open={mergeOpen}
		organizationId={orgId}
		excludeId={incident.id}
		heading="Merge with another incident"
		description="The older of the two keeps the detections and comments of both; the other one is resolved and points to it."
		submitLabel="Merge incidents"
		onPick={(other) => merge(other.id)}
	/>
{/if}

{#if conflicting}
	<ConfirmDialog
		bind:open={() => true, (v) => !v && (conflicting = null)}
		title="Merge instead of reopening?"
		description={`A newer incident of the same attacker is open: "${conflicting.title}". Merging keeps everything in the older one and reopens it.`}
		confirmLabel="Merge incidents"
		destructive={false}
		onConfirm={mergeConflicting}
	/>
{/if}

{#if orgId && incident}
	<FalsePositiveDialog
		bind:open={falsePositiveOpen}
		organizationId={orgId}
		incidentId={incident.id}
		ruleCount={summary?.rules.length}
		{mute}
		canAddExceptions={canEditRules}
		onDone={marked}
	/>
{/if}
