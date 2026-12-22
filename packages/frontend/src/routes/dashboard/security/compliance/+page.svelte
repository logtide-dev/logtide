<script lang="ts">
	import { browser } from '$app/environment';
	import { untrack } from 'svelte';
	import {
		COMPLIANCE_DISCLAIMER,
		COMPLIANCE_FRAMEWORKS,
		DETECTION_RETENTION_DAYS,
		type ComplianceControl,
		type ComplianceFrameworkId,
		type ComplianceReport,
		type ComplianceRule,
		type Project,
	} from '@logtide/shared';
	import { currentOrganization } from '$lib/stores/organization';
	import { scopeStore } from '$lib/stores/scope';
	import { layoutStore } from '$lib/stores/layout';
	import { toastStore } from '$lib/stores/toast';
	import { projectsAPI } from '$lib/api/projects';
	import { complianceAPI } from '$lib/api/compliance';
	import PageHeader from '$lib/components/app/PageHeader.svelte';
	import EmptyState from '$lib/components/app/EmptyState.svelte';
	import ScopeBar from '$lib/components/app/ScopeBar.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import Button from '$lib/components/ui/button/button.svelte';
	import { Skeleton } from '$lib/components/ui/skeleton';
	import Download from '@lucide/svelte/icons/download';
	import Printer from '@lucide/svelte/icons/printer';

	let maxWidthClass = $state('max-w-7xl');
	let containerPadding = $state('px-4 py-6');
	$effect(() => layoutStore.maxWidthClass.subscribe((v) => (maxWidthClass = v)));
	$effect(() => layoutStore.containerPadding.subscribe((v) => (containerPadding = v)));

	let framework = $state<ComplianceFrameworkId>('nis2');
	// Evidence is read over its own period, not the one of the explore pages.
	const PERIODS = [7, 30, 90, 180, 365];
	let days = $state(30);
	let projects = $state<Project[]>([]);
	let report = $state<ComplianceReport | null>(null);
	let loading = $state(false);
	let saving = $state(false);
	let error = $state('');
	let sequence = 0;
	// A control may hold thousands of rules: lists open in full only when asked,
	// and the choice of a rule to add is built for one control at a time.
	const SHOWN = 20;
	let showAll = $state<Record<string, boolean>>({});
	let adding = $state<string | null>(null);
	let loadedKey = '';

	const projectId = $derived($scopeStore.projectIds.length === 1 ? $scopeStore.projectIds[0] : undefined);
	const canManage = $derived(
		$currentOrganization?.role === 'owner' || $currentOrganization?.role === 'admin'
	);
	const proposals = $derived(
		(report?.controls ?? []).flatMap((c) =>
			c.rules.filter((r) => r.status === 'proposed').map((r) => ({ ruleId: r.ruleId, control: c.id }))
		)
	);

	// An identifier such as "Art. 21(2)(b)" is not one for HTML: spaces split the reference.
	function headingId(control: string): string {
		return `control-${control.replace(/[^A-Za-z0-9]+/g, '-')}`;
	}

	const STATE_LABEL = { draft: 'Draft', test: 'Test', production: 'Production', off: 'Off' } as const;

	function duration(seconds: number | null): string {
		if (seconds === null) return 'None closed';
		if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} min`;
		if (seconds < 172800) return `${(seconds / 3600).toFixed(1)} h`;
		return `${(seconds / 86400).toFixed(1)} days`;
	}

	function params() {
		const to = new Date();
		const from = new Date(to.getTime() - days * 86_400_000);
		return {
			organizationId: $currentOrganization!.id,
			projectId,
			framework,
			window: { from: from.toISOString(), to: to.toISOString() },
		};
	}

	async function load() {
		if (!$currentOrganization) return;
		const current = ++sequence;
		loading = true;
		error = '';
		try {
			const result = await complianceAPI.getReport(params());
			if (current === sequence) report = result;
		} catch (e) {
			if (current === sequence) error = e instanceof Error ? e.message : 'Failed to load';
		} finally {
			if (current === sequence) loading = false;
		}
	}

	async function decide(tags: Array<{ ruleId: string; control: string }>, status: 'confirmed' | 'dismissed') {
		const org = $currentOrganization;
		if (!org || tags.length === 0) return;
		saving = true;
		try {
			for (let i = 0; i < tags.length; i += 2000) {
				await complianceAPI.decide(org.id, framework, tags.slice(i, i + 2000).map((t) => ({ ...t, status })));
			}
			await load();
		} catch (e) {
			toastStore.error(e instanceof Error ? e.message : 'Could not save');
		} finally {
			saving = false;
		}
	}

	function addRule(control: ComplianceControl, event: Event) {
		const select = event.target as HTMLSelectElement;
		const ruleId = select.value;
		select.value = '';
		adding = null;
		if (ruleId) decide([{ ruleId, control: control.id }], 'confirmed');
	}

	async function exportCsv() {
		try {
			const blob = await complianceAPI.exportCsv(params());
			const url = URL.createObjectURL(blob);
			const link = document.createElement('a');
			link.href = url;
			link.download = `logtide-${framework}.csv`;
			link.click();
			URL.revokeObjectURL(url);
		} catch (e) {
			toastStore.error(e instanceof Error ? e.message : 'Export failed');
		}
	}

	function tagText(rule: ComplianceRule): string {
		if (rule.status === 'proposed') return 'Proposed';
		return rule.origin === 'pack' ? 'Tagged by its pack' : 'Confirmed';
	}

	$effect(() => {
		const org = $currentOrganization;
		if (!browser || !org) return;
		untrack(async () => {
			try {
				const result = await projectsAPI.getProjects(org.id);
				if ($currentOrganization?.id === org.id) projects = result.projects;
			} catch {
				projects = [];
			}
		});
	});

	$effect(() => {
		const org = $currentOrganization;
		void [projectId, days, framework];
		if (!browser || !org) return;
		untrack(() => {
			// Another organization or framework never stays on screen.
			const key = `${org.id}|${framework}`;
			if (key !== loadedKey) report = null;
			loadedKey = key;
			load();
		});
	});
</script>

<svelte:head>
	<title>Compliance tags - LogTide</title>
</svelte:head>

<div id="compliance-print" class="container mx-auto {containerPadding} {maxWidthClass}">
	<PageHeader title="Compliance tags" description="Which of your detection rules help with each control, and what they found.">
		{#snippet actions()}
			<div class="flex flex-wrap gap-2 print:hidden">
				<ScopeBar mode="multi" {projects} showTime={false} />
				<select class="h-8 rounded-md border border-input bg-background px-2 text-sm max-md:h-11" aria-label="Period" bind:value={days}>
					{#each PERIODS as period (period)}
						<option value={period}>Last {period} days</option>
					{/each}
				</select>
				<Button variant="outline" size="sm" class="h-8 max-md:h-11" disabled={!report} onclick={exportCsv}>
					<Download class="mr-1 h-4 w-4" aria-hidden="true" />
					Export CSV
				</Button>
				<Button variant="outline" size="sm" class="h-8 max-md:h-11" disabled={!report} onclick={() => window.print()}>
					<Printer class="mr-1 h-4 w-4" aria-hidden="true" />
					Print
				</Button>
			</div>
		{/snippet}
	</PageHeader>

	<p class="mb-4 rounded-lg border border-warning/60 bg-warning/10 p-3 text-sm" role="note">
		{COMPLIANCE_DISCLAIMER}
	</p>

	<div class="mb-4 flex flex-wrap gap-1 print:hidden" role="group" aria-label="Framework">
		{#each COMPLIANCE_FRAMEWORKS as f (f.id)}
			<Button
				variant={framework === f.id ? 'default' : 'outline'}
				size="sm"
				class="max-md:h-11"
				aria-pressed={framework === f.id}
				onclick={() => (framework = f.id)}
			>{f.name}</Button>
		{/each}
	</div>

	{#if error}
		<EmptyState variant="error" title="Could not load this page" description={error}>
			{#snippet actions()}
				<Button onclick={load}>Retry</Button>
			{/snippet}
		</EmptyState>
	{:else if !report}
		<Skeleton class="mb-3 h-32 w-full rounded-lg" />
		<Skeleton class="h-32 w-full rounded-lg" />
	{:else}
		<div class="mb-4 flex flex-wrap items-center justify-between gap-2 text-sm">
			<p data-testid="report-subject">
				<strong>{report.name}</strong>: {report.organizationName}, {report.projectName ?? 'all projects'}.
				{#if $scopeStore.projectIds.length > 1}
					{$scopeStore.projectIds.length} projects are selected: this report shows all of them.
				{/if}
				Evidence from <Timestamp value={report.evidenceFrom} /> to <Timestamp value={report.to} />.
				{#if report.evidenceFrom !== report.from}
					Detections are kept {DETECTION_RETENTION_DAYS} days, so nothing older is here.
				{/if}
				Logs are kept {report.logRetentionDays} days. The audit log is on
				{report.auditRetentionDays ? `and kept ${report.auditRetentionDays} days` : 'and not cut by age'}.
			</p>
			{#if canManage && proposals.length > 0}
				<Button size="sm" class="print:hidden max-md:h-11" disabled={saving} onclick={() => decide(proposals, 'confirmed')}>
					Confirm all {proposals.length.toLocaleString('en-US')} proposed
				</Button>
			{/if}
		</div>

		<div class="space-y-3" aria-busy={loading}>
			{#each report.controls as control (control.id)}
				<section class="rounded-lg border bg-card p-4 print:break-inside-avoid" aria-labelledby={headingId(control.id)}>
					<h2 id={headingId(control.id)} class="text-base font-semibold">{control.id}</h2>
					<p class="text-sm text-muted-foreground">{control.description}</p>
					<dl class="mt-2 flex flex-wrap gap-x-6 gap-y-1 text-sm">
						<div class="flex gap-1"><dt class="text-muted-foreground">Detections</dt><dd class="font-semibold tabular-nums">{control.detections.toLocaleString('en-US')}</dd></div>
						<div class="flex gap-1"><dt class="text-muted-foreground">Open incidents</dt><dd class="font-semibold tabular-nums">{control.incidentsOpen.toLocaleString('en-US')}</dd></div>
						<div class="flex gap-1"><dt class="text-muted-foreground">Closed incidents</dt><dd class="font-semibold tabular-nums">{control.incidentsClosed.toLocaleString('en-US')}</dd></div>
						<div class="flex gap-1"><dt class="text-muted-foreground">False positives, not counted</dt><dd class="font-semibold tabular-nums">{control.incidentsFalsePositive.toLocaleString('en-US')}</dd></div>
						<div class="flex gap-1"><dt class="text-muted-foreground">Mean time to close</dt><dd class="font-semibold">{duration(control.meanSecondsToClose)}</dd></div>
					</dl>
					{#if control.rules.some((r) => r.status === 'proposed')}
						<p class="mt-1 text-sm text-muted-foreground">Proposed tags are not counted. Confirm them to count their detections and incidents.</p>
					{/if}

					{#if control.rules.length === 0}
						<p class="mt-2 text-sm text-muted-foreground">No rule is tagged for this control.</p>
					{:else}
						<ul class="mt-2 divide-y divide-border">
							{#each showAll[control.id] ? control.rules : control.rules.slice(0, SHOWN) as rule (rule.ruleId)}
								<li class="flex flex-wrap items-center gap-x-3 gap-y-1 py-1.5 text-sm">
									<a class="min-w-0 flex-1 break-words hover:underline" href="/dashboard/security/rules/{rule.ruleId}">{rule.title}</a>
									<span class="text-muted-foreground">{STATE_LABEL[rule.state]}</span>
									<span class={rule.status === 'proposed' ? 'text-warning-text' : 'text-muted-foreground'}>{tagText(rule)}</span>
									{#if canManage}
										<span class="flex gap-1 print:hidden">
											{#if rule.status === 'proposed'}
												<Button variant="outline" size="sm" class="h-7 max-md:h-11" disabled={saving} aria-label="Confirm {rule.title} for {control.id}" onclick={() => decide([{ ruleId: rule.ruleId, control: control.id }], 'confirmed')}>Confirm</Button>
											{/if}
											<Button variant="ghost" size="sm" class="h-7 max-md:h-11" disabled={saving} aria-label="Remove {rule.title} from {control.id}" onclick={() => decide([{ ruleId: rule.ruleId, control: control.id }], 'dismissed')}>Remove</Button>
										</span>
									{/if}
								</li>
							{/each}
						</ul>
						{#if control.rules.length > SHOWN}
							<button type="button" class="mt-1 text-sm text-primary-text hover:underline max-md:min-h-11 print:hidden" aria-expanded={!!showAll[control.id]} onclick={() => (showAll[control.id] = !showAll[control.id])}>
								{showAll[control.id] ? 'Show fewer' : `Show all ${control.rules.length.toLocaleString('en-US')} rules`}
							</button>
							{#if !showAll[control.id]}
								<p class="hidden text-sm print:block">And {(control.rules.length - SHOWN).toLocaleString('en-US')} more rules. The CSV export lists them all.</p>
							{/if}
						{/if}
					{/if}

					{#if canManage}
						<div class="mt-2 print:hidden">
							{#if adding === control.id}
								<select
									class="h-8 max-w-full rounded-md border border-input bg-background px-2 text-sm max-md:h-11"
									aria-label="Add a rule to {control.id}"
									disabled={saving}
									onchange={(e) => addRule(control, e)}
								>
									<option value="">Choose a rule</option>
									{#each report.rules.filter((r) => !control.rules.some((t) => t.ruleId === r.id)) as r (r.id)}
										<option value={r.id}>{r.title}</option>
									{/each}
								</select>
							{:else}
								<Button variant="ghost" size="sm" class="h-8 max-md:h-11" aria-label="Add a rule to {control.id}" onclick={() => (adding = control.id)}>Add a rule</Button>
							{/if}
						</div>
					{/if}
				</section>
			{/each}
		</div>
		<p class="mt-4 text-sm text-muted-foreground">{report.disclaimer}</p>
	{/if}
</div>

<style>
	/* Only the report goes on paper, without the application around it. */
	@media print {
		:global(body *) {
			visibility: hidden;
		}
		#compliance-print,
		#compliance-print :global(*) {
			visibility: visible;
		}
		#compliance-print {
			position: absolute;
			inset: 0 auto auto 0;
			width: 100%;
			max-width: none;
		}
	}
</style>
