<script lang="ts">
	import { PAGE_KEYS } from '$lib/utils/page-shortcuts';
	import ListKeys from '$lib/components/app/ListKeys.svelte';
	import { browser } from '$app/environment';
	import { untrack, type Snippet } from 'svelte';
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
	import SecurityHeader from '$lib/components/siem/shared/SecurityHeader.svelte';
	import SegmentedControl from '$lib/components/siem/shared/SegmentedControl.svelte';
	import RowMenu from '$lib/components/siem/shared/RowMenu.svelte';
	import RulePicker from '$lib/components/siem/coverage/RulePicker.svelte';
	import ListPanel from '$lib/components/app/ListPanel.svelte';
	import EmptyState from '$lib/components/app/EmptyState.svelte';
	import ScopeBar from '$lib/components/app/ScopeBar.svelte';
	import Timestamp from '$lib/components/app/Timestamp.svelte';
	import { SelectField } from '$lib/components/ui/select';
	import Button from '$lib/components/ui/button/button.svelte';
	import { Skeleton } from '$lib/components/ui/skeleton';
	import ChevronRight from '@lucide/svelte/icons/chevron-right';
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
	// A control may hold thousands of rules: lists open in full only when asked.
	const SHOWN = 20;
	let showAll = $state<Record<string, boolean>>({});
	/** The controls whose rules are on screen. */
	let unfolded = $state<Record<string, boolean>>({});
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

	// The heading row and the rows share their columns. On a phone the numbers go below the text, with their names.
	const GRID =
		'grid items-center gap-x-3 px-3 grid-cols-[1rem_auto_auto_minmax(0,1fr)] md:grid-cols-[1rem_minmax(0,1fr)_4rem_5.5rem_7rem] lg:grid-cols-[1rem_minmax(0,1fr)_4rem_5.5rem_7rem_4rem]';
	const NUMBER = 'tabular-nums max-md:row-start-2 max-md:text-xs max-md:text-muted-foreground md:text-right';

	const n = (value: number) => value.toLocaleString('en-US');
	const plural = (value: number, one: string, many: string) => `${n(value)} ${value === 1 ? one : many}`;
	const proposed = (control: ComplianceControl) => control.rules.filter((r) => r.status === 'proposed');

	// svelte-check sees two copies of the Snippet type.
	const asSnippet = (s: unknown) => s as Snippet;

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
			if (key !== loadedKey) {
				report = null;
				unfolded = {};
				showAll = {};
			}
			loadedKey = key;
			load();
		});
	});

	const PERIOD_KEY = { key: PAGE_KEYS.time, label: 'Choose the period' };
	let controlList = $state<HTMLElement | null>(null);
</script>

<svelte:head>
	<title>Compliance tags - LogTide</title>
</svelte:head>

<div id="compliance-print" class="container mx-auto {containerPadding} {maxWidthClass}">
	<SecurityHeader
		section="compliance"
		description="Which of your detection rules help with each control, and what they found."
		more={[
			{ label: 'Export as CSV', icon: Download, disabled: !report, onSelect: exportCsv },
			{ label: 'Print this report', icon: Printer, disabled: !report, onSelect: () => window.print() },
		]}
	>
		{#snippet scope()}
			<ScopeBar mode="multi" {projects} showTime={false} />
			<SelectField
				class="w-auto min-w-36 max-md:h-11"
				aria-label="Period"
				shortcut={PERIOD_KEY}
				value={String(days)}
				onValueChange={(v) => (days = Number(v) as typeof days)}
				options={PERIODS.map((period) => ({ value: String(period), label: `Last ${period} days` }))}
			/>
		{/snippet}
	</SecurityHeader>

	<p class="mb-4 text-sm text-muted-foreground" role="note">{COMPLIANCE_DISCLAIMER}</p>

	<ListPanel label="Controls" heading={asSnippet(standard)} notices={report && !error ? asSnippet(subject) : undefined}>
		{#snippet controls()}
			{#if canManage && proposals.length > 0}
				<Button size="sm" variant="outline" class="print:hidden max-md:h-11" disabled={saving} onclick={() => decide(proposals, 'confirmed')}>
					Confirm all {n(proposals.length)} proposed
				</Button>
			{/if}
		{/snippet}

		{#if error}
			<EmptyState variant="error" title="Could not load this page" description={error}>
				{#snippet actions()}
					<Button size="sm" variant="outline" onclick={load}>Retry</Button>
				{/snippet}
			</EmptyState>
		{:else if !report}
			<div class="space-y-2" aria-busy="true">
				{#each [1, 2, 3, 4, 5, 6] as row (row)}<Skeleton class="w-full" height="3.25rem" />{/each}
			</div>
		{:else}
			<div class="print:hidden"><ListKeys list={controlList} /></div>
			<div bind:this={controlList} class="overflow-hidden rounded-md border print:border-0" aria-busy={loading}>
				<div class="{GRID} bg-muted py-2 text-xs font-medium text-muted-foreground max-md:hidden print:hidden" aria-hidden="true">
					<span></span>
					<span>Control</span>
					<span class="text-right">Rules</span>
					<span class="text-right">Detections</span>
					<span class="text-right">Open incidents</span>
					<span class="text-right max-lg:hidden">Closed</span>
				</div>
				<div class="divide-y divide-border">
					{#each report.controls as control (control.id)}
						{@const open = !!unfolded[control.id]}
						{@const waiting = proposed(control)}
						{@const id = headingId(control.id)}
						<section class="print:break-inside-avoid" aria-labelledby={id}>
							<h2>
								<button
									type="button"
									data-list-row
									data-list-open
									class="{GRID} w-full py-2 text-left text-sm hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
									aria-expanded={open}
									aria-controls="{id}-rules"
									onclick={() => (unfolded[control.id] = !open)}
								>
									<ChevronRight class="size-4 text-muted-foreground transition-transform print:hidden {open ? 'rotate-90' : ''}" aria-hidden="true" />
									<span class="min-w-0 max-md:col-span-3">
										<span {id} class="block font-medium">{control.id}</span>
										<span class="block text-xs text-muted-foreground">{control.description}</span>
										{#if waiting.length > 0}
											<span class="block text-xs text-warning-text">{plural(waiting.length, 'proposed rule', 'proposed rules')} to confirm</span>
										{/if}
									</span>
									<span class="{NUMBER} max-md:col-start-2">{n(control.rules.length)}<span class="md:sr-only">{control.rules.length === 1 ? ' rule' : ' rules'}</span></span>
									<span class="{NUMBER}">{n(control.detections)}<span class="md:sr-only">{control.detections === 1 ? ' detection' : ' detections'}</span></span>
									<span class="{NUMBER}">{n(control.incidentsOpen)}<span class="md:sr-only">{control.incidentsOpen === 1 ? ' open incident' : ' open incidents'}</span></span>
									<span class="{NUMBER} max-lg:hidden">{n(control.incidentsClosed)}<span class="sr-only"> closed</span></span>
								</button>
							</h2>

							<!-- On paper every control is unfolded. -->
							<div id="{id}-rules" class="space-y-3 border-t bg-muted/20 px-3 py-3 md:pl-10 print:block print:border-0 {open ? '' : 'hidden'}">
								<dl class="flex flex-wrap gap-x-6 gap-y-1 text-sm">
									<div class="flex gap-1 lg:hidden"><dt class="text-muted-foreground">Closed incidents</dt><dd class="font-medium tabular-nums">{n(control.incidentsClosed)}</dd></div>
									<div class="flex gap-1"><dt class="text-muted-foreground">False positives, not counted</dt><dd class="font-medium tabular-nums">{n(control.incidentsFalsePositive)}</dd></div>
									<div class="flex gap-1"><dt class="text-muted-foreground">Mean time to close</dt><dd class="font-medium">{duration(control.meanSecondsToClose)}</dd></div>
								</dl>

								{#if waiting.length > 0}
									<div class="flex flex-wrap items-center gap-x-3 gap-y-2 text-sm">
										<p class="text-muted-foreground">Proposed tags are not counted. Confirm them to count their detections and incidents.</p>
										{#if canManage}
											<Button
												variant="outline"
												size="sm"
												class="h-8 max-md:h-11 print:hidden"
												disabled={saving}
												onclick={() => decide(waiting.map((r) => ({ ruleId: r.ruleId, control: control.id })), 'confirmed')}
											>
												Confirm {plural(waiting.length, 'rule', 'rules')}<span class="sr-only"> for {control.id}</span>
											</Button>
										{/if}
									</div>
								{/if}

								{#if control.rules.length === 0}
									<p class="text-sm text-muted-foreground">No rule is tagged for this control.</p>
								{:else}
									<ul class="divide-y divide-border rounded-md border bg-card">
										{#each showAll[control.id] ? control.rules : control.rules.slice(0, SHOWN) as rule (rule.ruleId)}
											<li class="flex min-h-9 items-center gap-x-3 px-3 py-0.5 text-sm">
												<div class="flex min-w-0 flex-1 flex-wrap items-center gap-x-3">
													<a class="min-w-0 flex-1 basis-48 break-words hover:underline" href="/dashboard/security/rules/{rule.ruleId}">{rule.title}</a>
													<span class="text-xs text-muted-foreground">{STATE_LABEL[rule.state]}</span>
													<span class="text-xs {rule.status === 'proposed' ? 'text-warning-text' : 'text-muted-foreground'}">{tagText(rule)}</span>
												</div>
												{#if canManage}
													<span class="print:hidden">
														<RowMenu
															name="{rule.title} in {control.id}"
															actions={[
																...(rule.status === 'proposed'
																	? [{ label: 'Confirm', disabled: saving, onSelect: () => decide([{ ruleId: rule.ruleId, control: control.id }], 'confirmed') }]
																	: []),
																{
																	label: 'Remove from this control',
																	destructive: true,
																	disabled: saving,
																	onSelect: () => decide([{ ruleId: rule.ruleId, control: control.id }], 'dismissed'),
																},
															]}
														/>
													</span>
												{/if}
											</li>
										{/each}
									</ul>
									{#if control.rules.length > SHOWN}
										<button type="button" class="text-sm text-primary-text hover:underline max-md:min-h-11 print:hidden" aria-expanded={!!showAll[control.id]} onclick={() => (showAll[control.id] = !showAll[control.id])}>
											{showAll[control.id] ? 'Show fewer' : `Show all ${n(control.rules.length)} rules`}
										</button>
										{#if !showAll[control.id]}
											<p class="hidden text-sm print:block">And {n(control.rules.length - SHOWN)} more rules. The CSV export lists them all.</p>
										{/if}
									{/if}
								{/if}

								{#if canManage && open}
									<div class="print:hidden">
										<RulePicker
											label="Add a rule to {control.id}"
											rules={report.rules}
											taken={control.rules.map((r) => r.ruleId)}
											disabled={saving}
											onChoose={(ruleId) => decide([{ ruleId, control: control.id }], 'confirmed')}
										/>
									</div>
								{/if}
							</div>
						</section>
					{/each}
				</div>
			</div>
		{/if}
	</ListPanel>
</div>

{#snippet standard()}
	<div class="print:hidden max-md:w-full">
		<SegmentedControl
			label="Standard"
			options={COMPLIANCE_FRAMEWORKS.map((f) => ({ value: f.id, label: f.name }))}
			value={framework}
			onChange={(id) => (framework = id)}
		/>
	</div>
	<span class="hidden font-medium print:inline">{report?.name ?? ''}</span>
{/snippet}

{#snippet subject()}
	<p class="text-xs text-muted-foreground" data-testid="report-subject">
		{report!.organizationName}, {report!.projectName ?? 'all projects'}.
		{#if $scopeStore.projectIds.length > 1}
			{$scopeStore.projectIds.length} projects are selected: this report shows all of them.
		{/if}
		Evidence from <Timestamp value={report!.evidenceFrom} /> to <Timestamp value={report!.to} />.
		{#if report!.evidenceFrom !== report!.from}
			Detections are kept {DETECTION_RETENTION_DAYS} days, so nothing older is here.
		{/if}
		Logs are kept {report!.logRetentionDays} days. The audit log is on
		{report!.auditRetentionDays ? `and kept ${report!.auditRetentionDays} days` : 'and not cut by age'}.
	</p>
{/snippet}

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
