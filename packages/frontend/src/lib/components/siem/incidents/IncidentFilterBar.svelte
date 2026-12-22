<script lang="ts">
	import {
		INCIDENT_PRIORITIES,
		TLP_LEVELS,
		type IncidentPriority,
		type IncidentStatus,
		type Severity,
		type Tlp,
	} from '@logtide/shared';
	import { Input } from '$lib/components/ui/input';
	import ListFilters from '$lib/components/app/ListFilters.svelte';
	import ListSearch from '$lib/components/app/ListSearch.svelte';
	import type { IncidentSource } from '$lib/api/incidents';
	import MoreFilters from '$lib/components/app/MoreFilters.svelte';
	import FilterChips from '$lib/components/app/FilterChips.svelte';
	import FilterChoices from '$lib/components/app/FilterChoices.svelte';
	import type { FilterChip } from '$lib/components/app/filter-chips';
	import FilterMultiSelect from './FilterMultiSelect.svelte';
	import {
		DEFAULT_STATUS_FILTER,
		INCIDENT_SOURCE_LABEL,
		INCIDENT_STATUS_LABEL,
		type InboxAssignee,
		type InboxUrlState,
	} from './incident-model';
	import { detectionsAPI, DetectionApiError } from '$lib/api/detections';
	import { untrack } from 'svelte';

	interface Props {
		/** To name what the rule filter points at. */
		organizationId: string | null;
		status: IncidentStatus[] | 'all';
		severity: Severity[];
		source: IncidentSource[];
		assignee: InboxAssignee;
		service?: string;
		technique?: string;
		ruleId?: string;
		priority?: IncidentPriority[];
		tlp?: (Tlp | 'none')[];
		q?: string;
		from?: string;
		to?: string;
		onChange: (patch: Partial<InboxUrlState>) => void;
		onReset: () => void;
	}

	let {
		organizationId,
		status,
		severity,
		source,
		assignee,
		service,
		technique,
		ruleId,
		priority = [],
		tlp = [],
		q,
		from,
		to,
		onChange,
		onReset,
	}: Props = $props();

	const priorityOptions = INCIDENT_PRIORITIES.map((p) => ({ value: p, label: p }));
	const tlpOptions = [
		...TLP_LEVELS.map((t) => ({ value: t, label: `TLP:${t}` })),
		{ value: 'none', label: 'Not set' },
	];

	// Follows the URL, and is sent to it on Enter or when the field is left.
	let search = $state('');
	$effect(() => {
		search = q ?? '';
	});
	function applySearch() {
		const next = search.trim();
		if (next !== (q ?? '')) onChange({ q: next || undefined });
	}

	const STATUS_ORDER: IncidentStatus[] = ['open', 'investigating', 'resolved', 'false_positive'];
	const statusOptions = STATUS_ORDER.map((s) => ({ value: s, label: INCIDENT_STATUS_LABEL[s] }));
	const sourceOptions = (['sigma', 'alert', 'monitor', 'manual', 'hardware', 'external'] as IncidentSource[]).map((s) => ({
		value: s,
		label: INCIDENT_SOURCE_LABEL[s],
	}));
	const severityOptions = (['critical', 'high', 'medium', 'low', 'informational'] as Severity[]).map(
		(s) => ({ value: s, label: s.charAt(0).toUpperCase() + s.slice(1) })
	);
	const assigneeOptions: { value: InboxAssignee; label: string }[] = [
		{ value: 'me', label: 'Me' },
		{ value: 'unassigned', label: 'Unassigned' },
		{ value: 'anyone', label: 'Anyone' },
	];

	const statusSelected = $derived(status === 'all' ? [] : status);

	function onStatusChange(next: string[]) {
		// Nothing or everything selected means no status filter.
		if (next.length === 0 || next.length === STATUS_ORDER.length) onChange({ status: 'all' });
		else onChange({ status: next as IncidentStatus[] });
	}

	const statusAtDefault = $derived(
		status !== 'all' &&
			status.length === DEFAULT_STATUS_FILTER.length &&
			DEFAULT_STATUS_FILTER.every((s) => status.includes(s))
	);

	// The address carries the id only: the chip shows the name. The id can be of a
	// Sigma rule, a detector or a rule of a receiver.
	let names = $state<Record<string, string>>({});
	$effect(() => {
		const id = ruleId;
		const org = organizationId;
		if (!id || !org || untrack(() => names[id])) return;
		detectionsAPI
			.source(org, id)
			.then(({ title }) => (names[id] = title))
			.catch((e) => {
				names[id] = e instanceof DetectionApiError && e.status === 404 ? 'Deleted rule' : 'Name not available';
			});
	});

	const mainCount = $derived((statusAtDefault ? 0 : 1) + severity.length + (assignee === 'anyone' ? 0 : 1));
	const rareCount = $derived(
		source.length + priority.length + tlp.length + (from ? 1 : 0) + (to ? 1 : 0) + [service, technique, ruleId].filter(Boolean).length
	);

	const labelOf = (options: { value: string; label: string }[], value: string) =>
		options.find((o) => o.value === value)?.label ?? value;

	// Everything that narrows the list, or widens it from how it starts, has its way out here.
	const chips = $derived.by<FilterChip[]>(() => {
		const list: FilterChip[] = [];
		const add = (label: string, patch: Partial<InboxUrlState>) => list.push({ label, onRemove: () => onChange(patch) });
		if (q) add(`Search: ${q}`, { q: undefined });
		if (!statusAtDefault) {
			const value = status === 'all' ? 'All' : status.map((s) => INCIDENT_STATUS_LABEL[s]).join(', ');
			add(`Status: ${value}`, { status: [...DEFAULT_STATUS_FILTER] });
		}
		for (const s of severity) add(`Severity: ${labelOf(severityOptions, s)}`, { severity: severity.filter((x) => x !== s) });
		if (assignee !== 'anyone') add(`Assignee: ${labelOf(assigneeOptions, assignee)}`, { assignee: 'anyone' });
		for (const s of source) add(`Source: ${INCIDENT_SOURCE_LABEL[s]}`, { source: source.filter((x) => x !== s) });
		for (const p of priority) add(`Priority: ${p}`, { priority: priority.filter((x) => x !== p) });
		for (const t of tlp) add(`TLP: ${t === 'none' ? 'Not set' : t}`, { tlp: tlp.filter((x) => x !== t) });
		if (from) add(`From: ${from}`, { from: undefined });
		if (to) add(`To: ${to}`, { to: undefined });
		if (service) add(`Service: ${service}`, { service: undefined });
		if (technique) add(`Technique: ${technique}`, { technique: undefined });
		if (ruleId) add(`Rule: ${names[ruleId] ?? 'Loading'}`, { ruleId: undefined });
		return list;
	});
</script>

<div class="space-y-2">
	<ListFilters data-testid="incident-filter-bar">
		<form
			class="flex min-w-48 flex-1 max-md:min-w-0"
			role="search"
			onsubmit={(e) => {
				e.preventDefault();
				applySearch();
			}}
		>
			<ListSearch
				label="Search in titles"
				placeholder="Search in titles"
				maxlength={200}
				bind:value={search}
				onblur={applySearch}
			/>
		</form>
		<MoreFilters {mainCount} count={rareCount}>
			{#snippet main()}
				<FilterMultiSelect
					label="Status"
					options={statusOptions}
					selected={statusSelected}
					emptyLabel="All"
					onChange={onStatusChange}
				/>
				<FilterMultiSelect
					label="Severity"
					options={severityOptions}
					selected={severity}
					onChange={(next) => onChange({ severity: next as Severity[] })}
				/>
				<div role="group" aria-label="Assignee" class="inline-flex h-9 items-center rounded-md border border-input bg-background p-0.5 max-md:h-auto max-md:w-full">
					{#each assigneeOptions as option (option.value)}
						<button
							type="button"
							aria-pressed={assignee === option.value}
							class="rounded px-2.5 py-1 text-xs font-medium max-md:h-9 max-md:flex-1 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring {assignee ===
							option.value
								? 'bg-primary text-primary-foreground'
								: 'text-muted-foreground hover:text-foreground'}"
							onclick={() => onChange({ assignee: option.value })}
						>
							{option.label}
						</button>
					{/each}
				</div>
			{/snippet}
			<FilterChoices
				label="Source"
				heading
				options={sourceOptions}
				selected={source}
				onChange={(next) => onChange({ source: next as IncidentSource[] })}
			/>
			<FilterChoices
				label="Priority"
				heading
				options={priorityOptions}
				selected={priority}
				onChange={(next) => onChange({ priority: next as IncidentPriority[] })}
			/>
			<FilterChoices
				label="TLP"
				heading
				options={tlpOptions}
				selected={tlp}
				onChange={(next) => onChange({ tlp: next as (Tlp | 'none')[] })}
			/>
			<div role="group" aria-label="Created" class="space-y-2">
				<p class="text-xs font-medium text-muted-foreground" aria-hidden="true">Created</p>
				<label class="flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
					From
					<Input
						type="date"
						aria-label="Created from"
						class="h-9 w-44 min-w-0 focus-within:ring-2 focus-within:ring-ring max-md:h-11"
						value={from ?? ''}
						max={to}
						onchange={(e) => onChange({ from: e.currentTarget.value || undefined })}
					/>
				</label>
				<label class="flex items-center justify-between gap-2 text-xs font-medium text-muted-foreground">
					To
					<Input
						type="date"
						aria-label="Created until"
						class="h-9 w-44 min-w-0 focus-within:ring-2 focus-within:ring-ring max-md:h-11"
						value={to ?? ''}
						min={from}
						onchange={(e) => onChange({ to: e.currentTarget.value || undefined })}
					/>
				</label>
			</div>
		</MoreFilters>
	</ListFilters>
	<FilterChips {chips} onClear={onReset} />
</div>
