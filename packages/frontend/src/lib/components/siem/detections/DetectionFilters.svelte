<script lang="ts">
	import { untrack } from 'svelte';
	import { DETECTION_SOURCE_FILTERS } from '@logtide/shared';
	import type { DetectionEntityType, DetectionSourceFilter, PackCategory, Severity } from '@logtide/shared';
	import FilterMultiSelect from '$lib/components/siem/incidents/FilterMultiSelect.svelte';
	import { Button } from '$lib/components/ui/button';
	import { Input } from '$lib/components/ui/input';
	import { Checkbox } from '$lib/components/ui/checkbox';
	import { SelectField } from '$lib/components/ui/select';
	import { severityLabel } from '$lib/utils/severity';
	import RuleFilter from './RuleFilter.svelte';
	import {
		CATEGORIES,
		ENTITY_LABEL,
		ENTITY_TYPES,
		hasFilters,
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

	// The inputs follow the address (links, back button).
	$effect(() => {
		const s = filters.service ?? '';
		const e = filters.entity;
		untrack(() => {
			service = s;
			entityValue = e?.value ?? '';
			if (e) entityType = e.type;
		});
	});

	function apply(event: SubmitEvent) {
		event.preventDefault();
		const value = entityValue.trim();
		onChange({
			service: service.trim() || undefined,
			entity: value ? { type: entityType, value } : undefined,
		});
	}
</script>

<div class="flex flex-wrap items-center gap-2">
	<RuleFilter {organizationId} ruleId={filters.ruleId} onChange={(ruleId) => onChange({ ruleId })} />
	<FilterMultiSelect
		label="Source"
		options={DETECTION_SOURCE_FILTERS.map((s) => ({ value: s, label: SOURCE_FILTER_LABEL[s] }))}
		selected={filters.source}
		onChange={(next) => onChange({ source: next as DetectionSourceFilter[] })}
	/>
	<FilterMultiSelect
		label="Severity"
		options={SEVERITY_ORDER.map((s) => ({ value: s, label: severityLabel(s) }))}
		selected={filters.severity}
		onChange={(next) => onChange({ severity: next as Severity[] })}
	/>
	<FilterMultiSelect
		label="Category"
		options={CATEGORIES.map((c) => ({ value: c, label: c.charAt(0).toUpperCase() + c.slice(1) }))}
		selected={filters.category}
		onChange={(next) => onChange({ category: next as PackCategory[] })}
	/>
	<form class="flex flex-wrap items-center gap-2 max-md:w-full" onsubmit={apply} aria-label="Service and entity">
		<Input class="h-9 w-40 max-md:h-11 max-md:w-full" aria-label="Service" placeholder="Service" maxlength={255} bind:value={service} />
		<SelectField
			aria-label="Entity type"
			class="h-9 w-28 max-md:h-11"
			value={entityType}
			onValueChange={(v) => (entityType = v as DetectionEntityType)}
			options={ENTITY_TYPES.map((t) => ({ value: t, label: ENTITY_LABEL[t] }))}
		/>
		<Input
			class="h-9 w-44 max-md:h-11 max-md:flex-1"
			aria-label="Entity value"
			placeholder="Address, user or host"
			maxlength={500}
			bind:value={entityValue}
		/>
		<Button type="submit" variant="outline" size="sm" class="max-md:h-11">Apply</Button>
	</form>
	{#if !filters.test}
		<!-- A test detection never has an incident. -->
		<label class="flex items-center gap-2 px-1 text-sm max-md:h-11">
			<Checkbox checked={filters.withoutIncident} onCheckedChange={(v) => onChange({ withoutIncident: v === true })} />
			Without incident
		</label>
	{/if}
	<label class="flex items-center gap-2 px-1 text-sm max-md:h-11">
		<Checkbox checked={filters.test} onCheckedChange={(v) => onChange({ test: v === true, withoutIncident: false })} />
		Rules in test
	</label>
	{#if hasFilters(filters)}
		<Button variant="ghost" size="sm" onclick={onReset}>Reset filters</Button>
	{/if}
</div>
