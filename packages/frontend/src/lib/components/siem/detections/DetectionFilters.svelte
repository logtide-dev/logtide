<script lang="ts">
	import { untrack } from 'svelte';
	import { DETECTION_SOURCE_FILTERS } from '@logtide/shared';
	import type { DetectionEntityType, DetectionSourceFilter, PackCategory, Severity } from '@logtide/shared';
	import ListFilters from '$lib/components/app/ListFilters.svelte';
	import ListSearch from '$lib/components/app/ListSearch.svelte';
	import MoreFilters from '$lib/components/app/MoreFilters.svelte';
	import FilterChips from '$lib/components/app/FilterChips.svelte';
	import FilterChoices from '$lib/components/app/FilterChoices.svelte';
	import type { FilterChip } from '$lib/components/app/filter-chips';
	import FilterMultiSelect from '$lib/components/siem/incidents/FilterMultiSelect.svelte';
	import { Input } from '$lib/components/ui/input';
	import { SelectField } from '$lib/components/ui/select';
	import { detectionsAPI, DetectionApiError } from '$lib/api/detections';
	import { severityLabel } from '$lib/utils/severity';
	import RuleFilter from './RuleFilter.svelte';
	import {
		CATEGORIES,
		ENTITY_LABEL,
		ENTITY_TYPES,
		entityText,
		entityTypeOf,
		SEVERITY_ORDER,
		SOURCE_FILTER_LABEL,
		type DetectionFilterState,
	} from './detections-model';

	interface Props {
		organizationId: string;
		filters: DetectionFilterState;
		onChange: (patch: Partial<DetectionFilterState>) => void;
		onReset: () => void;
	}

	let { organizationId, filters, onChange, onReset }: Props = $props();

	let service = $state('');
	let entityType = $state<DetectionEntityType>('ip');
	let entityValue = $state('');

	/** The names behind the rule ids seen so far: the address has the id only. */
	let names = $state<Record<string, string>>({});
	/** Ids that turned out to be of a detector. */
	let detectors = $state<Record<string, boolean>>({});
	const ruleName = $derived(filters.ruleId ? (names[filters.ruleId] ?? '') : '');
	const isDetector = $derived(!!filters.ruleId && !!detectors[filters.ruleId]);

	$effect(() => {
		const id = filters.ruleId;
		const org = organizationId;
		if (!id || untrack(() => names[id])) return;
		// The id can be of a Sigma rule, a detector or a rule of a receiver.
		detectionsAPI
			.source(org, id)
			.then(({ kind, title }) => {
				names[id] = title;
				detectors[id] = kind === 'detector';
			})
			.catch((e) => {
				names[id] = e instanceof DetectionApiError && e.status === 404 ? 'Deleted rule' : 'Name not available';
			});
	});

	function chooseRule(ruleId: string | undefined, name?: string) {
		if (ruleId && name) names[ruleId] = name;
		onChange({ ruleId });
	}

	// The inputs follow the address (links, back button).
	const serviceNow = $derived(filters.service ?? '');
	const entityNow = $derived(filters.entity ? `${filters.entity.type}:${filters.entity.value}` : '');
	$effect(() => {
		const s = serviceNow;
		untrack(() => (service = s));
	});
	$effect(() => {
		void entityNow;
		untrack(() => {
			entityValue = filters.entity?.value ?? '';
			if (filters.entity) entityType = filters.entity.type;
		});
	});

	function searchEntity(type?: DetectionEntityType) {
		const value = entityValue.trim();
		if (type) entityType = type;
		// A type chosen by hand is the last word; otherwise the value says what it is.
		else if (value && value !== filters.entity?.value) entityType = entityTypeOf(value, entityType);
		const next = value ? `${entityType}:${value}` : '';
		if (next !== entityNow) onChange({ entity: value ? { type: entityType, value } : undefined });
	}

	function searchService() {
		const value = service.trim();
		if (value !== serviceNow) onChange({ service: value || undefined });
	}

	const onEnter = (run: () => void) => (e: KeyboardEvent) => {
		if (e.key !== 'Enter') return;
		e.preventDefault();
		run();
	};

	const CATEGORY_OPTIONS = CATEGORIES.map((c) => ({ value: c, label: c.charAt(0).toUpperCase() + c.slice(1) }));
	const SEVERITY_OPTIONS = SEVERITY_ORDER.map((s) => ({ value: s, label: severityLabel(s) }));
	const SOURCE_OPTIONS = DETECTION_SOURCE_FILTERS.map((s) => ({ value: s, label: SOURCE_FILTER_LABEL[s] }));

	const mainCount = $derived(filters.severity.length + (filters.ruleId ? 1 : 0));
	const rareCount = $derived(
		filters.source.length + filters.category.length + (filters.service ? 1 : 0) + (filters.withoutIncident ? 1 : 0) + (filters.test ? 1 : 0)
	);

	const chips = $derived.by<FilterChip[]>(() => {
		const list: FilterChip[] = [];
		const { entity, ruleId } = filters;
		if (entity) list.push({ label: `${ENTITY_LABEL[entity.type]}: ${entityText(entity.value)}`, onRemove: () => onChange({ entity: undefined }) });
		for (const s of filters.severity) {
			list.push({ label: `Severity: ${severityLabel(s)}`, onRemove: () => onChange({ severity: filters.severity.filter((x) => x !== s) }) });
		}
		if (ruleId) list.push({ label: `${isDetector ? 'Detector' : 'Rule'}: ${ruleName || 'Loading'}`, onRemove: () => onChange({ ruleId: undefined }) });
		if (filters.service) list.push({ label: `Service: ${filters.service}`, onRemove: () => onChange({ service: undefined }) });
		for (const s of filters.source) {
			list.push({ label: `Source: ${SOURCE_FILTER_LABEL[s]}`, onRemove: () => onChange({ source: filters.source.filter((x) => x !== s) }) });
		}
		for (const c of filters.category) {
			const label = CATEGORY_OPTIONS.find((o) => o.value === c)?.label ?? c;
			list.push({ label: `Category: ${label}`, onRemove: () => onChange({ category: filters.category.filter((x) => x !== c) }) });
		}
		if (filters.withoutIncident) list.push({ label: 'Without incident', onRemove: () => onChange({ withoutIncident: false }) });
		if (filters.test) list.push({ label: 'Rules in test', onRemove: () => onChange({ test: false }) });
		return list;
	});

	// A test detection never has an incident.
	const showOptions = $derived([
		...(filters.test ? [] : [{ value: 'withoutIncident', label: 'Without incident' }]),
		{ value: 'test', label: 'Rules in test', hint: 'What rules and detectors in test found, apart from the rest' },
	]);

	function chooseShow(next: string[]) {
		const test = next.includes('test');
		onChange({ test, withoutIncident: !test && next.includes('withoutIncident') });
	}
</script>

<div class="space-y-2">
	<ListFilters>
		<ListSearch
			label="Search by IP address, user or host"
			placeholder="Search an IP address, user or host, Enter"
			maxlength={500}
			bind:value={entityValue}
			onkeydown={onEnter(() => searchEntity())}
			onblur={() => searchEntity()}
		/>
		<SelectField
			aria-label="What to search"
			class="w-28 max-md:h-11"
			value={entityType}
			onValueChange={(v) => searchEntity(v as DetectionEntityType)}
			options={ENTITY_TYPES.map((t) => ({ value: t, label: ENTITY_LABEL[t] }))}
		/>
		<MoreFilters {mainCount} count={rareCount}>
			{#snippet main()}
				<FilterMultiSelect
					label="Severity"
					options={SEVERITY_OPTIONS}
					selected={filters.severity}
					onChange={(next) => onChange({ severity: next as Severity[] })}
				/>
				<RuleFilter {organizationId} ruleId={filters.ruleId} name={ruleName} detector={isDetector} onChange={chooseRule} />
			{/snippet}
			<div>
				<p class="mb-1 text-xs font-medium text-muted-foreground" aria-hidden="true">Service</p>
				<Input
					class="h-9 max-md:h-11"
					aria-label="Service"
					placeholder="Exact name, Enter"
					maxlength={255}
					bind:value={service}
					onkeydown={onEnter(searchService)}
					onblur={searchService}
				/>
			</div>
			<FilterChoices
				label="Source"
				heading
				options={SOURCE_OPTIONS}
				selected={filters.source}
				onChange={(next) => onChange({ source: next as DetectionSourceFilter[] })}
			/>
			<FilterChoices
				label="Category"
				heading
				options={CATEGORY_OPTIONS}
				selected={filters.category}
				onChange={(next) => onChange({ category: next as PackCategory[] })}
			/>
			<FilterChoices
				label="Show only"
				heading
				options={showOptions}
				selected={[...(filters.withoutIncident ? ['withoutIncident'] : []), ...(filters.test ? ['test'] : [])]}
				onChange={chooseShow}
			/>
		</MoreFilters>
	</ListFilters>
	<FilterChips {chips} onClear={onReset} />
</div>
