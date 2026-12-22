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
	import Button from '$lib/components/ui/button/button.svelte';
	import X from '@lucide/svelte/icons/x';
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

	const atDefaults = $derived(
		status !== 'all' &&
			status.length === DEFAULT_STATUS_FILTER.length &&
			DEFAULT_STATUS_FILTER.every((s) => status.includes(s)) &&
			severity.length === 0 &&
			source.length === 0 &&
			assignee === 'anyone' &&
			!service &&
			!technique &&
			!ruleId &&
			priority.length === 0 &&
			tlp.length === 0 &&
			!q &&
			!from &&
			!to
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

	const chips = $derived(
		[
			service ? { key: 'service', label: 'Service', value: service } : null,
			technique ? { key: 'technique', label: 'Technique', value: technique } : null,
			ruleId ? { key: 'ruleId', label: 'Rule', value: names[ruleId] ?? 'Loading' } : null,
		].filter((c): c is { key: 'service' | 'technique' | 'ruleId'; label: string; value: string } => c !== null)
	);
</script>

<ListFilters data-testid="incident-filter-bar">
	<form
		class="flex min-w-56 flex-1 max-md:min-w-0 max-md:basis-full"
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
	<div class="grid w-full grid-cols-1 gap-2 min-[480px]:grid-cols-3 md:contents">
	<FilterMultiSelect
		label="Status"
		options={statusOptions}
		selected={statusSelected}
		emptyLabel="All"
		onChange={onStatusChange}
	/>
	<FilterMultiSelect
		label="Source"
		options={sourceOptions}
		selected={source}
		onChange={(next) => onChange({ source: next as IncidentSource[] })}
	/>
	<FilterMultiSelect
		label="Severity"
		options={severityOptions}
		selected={severity}
		onChange={(next) => onChange({ severity: next as Severity[] })}
	/>
	<FilterMultiSelect
		label="Priority"
		options={priorityOptions}
		selected={priority}
		onChange={(next) => onChange({ priority: next as IncidentPriority[] })}
	/>
	<FilterMultiSelect
		label="TLP"
		options={tlpOptions}
		selected={tlp}
		onChange={(next) => onChange({ tlp: next as (Tlp | 'none')[] })}
	/>
	</div>

	<div class="flex items-center gap-2 max-md:w-full max-md:flex-col max-md:items-stretch">
		<label class="flex min-w-0 items-center gap-1 text-xs text-muted-foreground max-md:[&>input]:flex-1">
			From
			<Input
				type="date"
				aria-label="Created from"
				class="h-9 w-36 min-w-0 focus-within:ring-2 focus-within:ring-ring max-md:h-11 max-md:w-full"
				value={from ?? ''}
				max={to}
				onchange={(e) => onChange({ from: e.currentTarget.value || undefined })}
			/>
		</label>
		<label class="flex min-w-0 items-center gap-1 text-xs text-muted-foreground max-md:[&>input]:flex-1">
			To
			<Input
				type="date"
				aria-label="Created until"
				class="h-9 w-36 min-w-0 focus-within:ring-2 focus-within:ring-ring max-md:h-11 max-md:w-full"
				value={to ?? ''}
				min={from}
				onchange={(e) => onChange({ to: e.currentTarget.value || undefined })}
			/>
		</label>
	</div>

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

	{#each chips as chip (chip.key)}
		<span class="inline-flex items-center gap-1 rounded-full border bg-muted px-2.5 py-0.5 text-xs">
			<span class="text-muted-foreground">{chip.label}:</span>
			<span class="max-w-[12rem] truncate">{chip.value}</span>
			<button
				type="button"
				class="rounded-full p-0.5 hover:bg-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
				aria-label="Remove {chip.label.toLowerCase()} filter"
				onclick={() => onChange({ [chip.key]: undefined })}
			>
				<X class="size-3" aria-hidden="true" />
			</button>
		</span>
	{/each}

	{#if !atDefaults}
		<Button variant="ghost" size="sm" onclick={onReset}>Reset filters</Button>
	{/if}
</ListFilters>
