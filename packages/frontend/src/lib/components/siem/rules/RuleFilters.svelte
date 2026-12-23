<script lang="ts">
  import { MITRE_TACTICS, SIGMA_LEVELS } from '@logtide/shared';
  import { SelectField } from '$lib/components/ui/select';
  import ListFilters from '$lib/components/app/ListFilters.svelte';
  import ListSearch from '$lib/components/app/ListSearch.svelte';
  import MoreFilters from '$lib/components/app/MoreFilters.svelte';
  import FilterChips from '$lib/components/app/FilterChips.svelte';
  import FilterChoices from '$lib/components/app/FilterChoices.svelte';
  import type { FilterChip } from '$lib/components/app/filter-chips';
  import FilterMultiSelect from '$lib/components/siem/incidents/FilterMultiSelect.svelte';
  import { EMPTY_RULE_FILTERS, type RuleFilterValue } from './rule-filters';
  import { READINESS_STATES } from './readiness';
  import { RULE_STATE_OPTIONS } from './rule-states';

  interface Props {
    value: RuleFilterValue;
    onChange: (value: RuleFilterValue) => void;
    /** With more than one, a project can be chosen. */
    projects?: Array<{ id: string; name: string }>;
  }

  let { value, onChange, projects = [] }: Props = $props();

  const DEBOUNCE_MS = 300;

  const SEVERITY_LABELS: Record<string, string> = {
    informational: 'Info',
    low: 'Low',
    medium: 'Medium',
    high: 'High',
    critical: 'Critical',
  };
  const SEVERITIES = SIGMA_LEVELS.map((level) => ({ value: level as string, label: SEVERITY_LABELS[level] }));
  const SOURCES = [
    { value: 'custom', label: 'Custom' },
    { value: 'sigmahq', label: 'SigmaHQ' },
    { value: 'pack', label: 'Packs' },
    { value: 'repository', label: 'Repositories' },
  ];
  const TACTICS = Object.entries(MITRE_TACTICS).map(([key, t]) => ({ value: key, label: t.name as string }));
  const ACTIVITY = [
    { value: 'quiet', label: 'In a quiet period' },
    { value: 'neverFired', label: 'Never fired' },
  ];

  // The text box keeps its own copy so typing is not fought by URL round trips.
  let text = $state('');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastEmitted = '';

  $effect(() => {
    // Follow external changes (Clear, back button) but not our own echo.
    if (value.q !== lastEmitted) {
      text = value.q;
      lastEmitted = value.q;
    }
  });

  $effect(() => () => clearTimeout(timer));

  function onInput(next: string) {
    text = next;
    clearTimeout(timer);
    timer = setTimeout(() => {
      lastEmitted = next;
      onChange({ ...value, q: next });
    }, DEBOUNCE_MS);
  }

  function emit(patch: Partial<RuleFilterValue>) {
    clearTimeout(timer);
    lastEmitted = text;
    onChange({ ...value, q: text, ...patch });
  }

  function clear() {
    clearTimeout(timer);
    text = '';
    lastEmitted = '';
    onChange(EMPTY_RULE_FILTERS);
  }

  const mainCount = $derived(value.state.length + value.severity.length + value.readiness.length);
  const rareCount = $derived(
    value.source.length + value.tactic.length + (value.project ? 1 : 0) + (value.quiet ? 1 : 0) + (value.neverFired ? 1 : 0),
  );

  type ListKey = 'state' | 'severity' | 'readiness' | 'source' | 'tactic';

  const chips = $derived.by<FilterChip[]>(() => {
    const of = (key: ListKey, name: string, options: Array<{ value: string; label: string }>): FilterChip[] =>
      value[key].map((v) => ({
        label: `${name}: ${options.find((o) => o.value === v)?.label ?? v}`,
        onRemove: () => emit({ [key]: value[key].filter((x) => x !== v) }),
      }));
    return [
      ...(value.q ? [{ label: `Search: ${value.q}`, onRemove: () => { text = ''; emit({ q: '' }); } }] : []),
      ...of('state', 'State', RULE_STATE_OPTIONS),
      ...of('severity', 'Severity', SEVERITIES),
      ...of('readiness', 'Can it match', READINESS_STATES),
      ...of('source', 'Source', SOURCES),
      ...of('tactic', 'Tactic', TACTICS),
      ...(value.project
        ? [{ label: `Project: ${projects.find((p) => p.id === value.project)?.name ?? 'Unknown'}`, onRemove: () => emit({ project: '' }) }]
        : []),
      ...(value.quiet ? [{ label: 'In a quiet period', onRemove: () => emit({ quiet: false }) }] : []),
      ...(value.neverFired ? [{ label: 'Never fired', onRemove: () => emit({ neverFired: false }) }] : []),
    ];
  });
</script>

<div class="space-y-2">
  <ListFilters>
    <ListSearch label="Search rules" placeholder="Search rules by name" bind:value={() => text, onInput} />
    <MoreFilters {mainCount} count={rareCount}>
      {#snippet main()}
        <FilterMultiSelect
          label="State"
          options={RULE_STATE_OPTIONS}
          selected={value.state}
          onChange={(state) => emit({ state })}
        />
        <FilterMultiSelect label="Severity" options={SEVERITIES} selected={value.severity} onChange={(severity) => emit({ severity })} />
        <FilterMultiSelect
          label="Can it match"
          options={READINESS_STATES}
          selected={value.readiness}
          onChange={(readiness) => emit({ readiness })}
        />
      {/snippet}
      <FilterChoices label="Source" heading options={SOURCES} selected={value.source} onChange={(source) => emit({ source })} />
      <div>
        <p class="mb-1 text-xs font-medium text-muted-foreground" aria-hidden="true">Tactic</p>
        <SelectField
          aria-label="Tactic"
          class="w-full max-md:h-11"
          value={value.tactic[0] ?? ''}
          onValueChange={(v) => emit({ tactic: v ? [v] : [] })}
          options={[{ value: '', label: 'All tactics' }, ...TACTICS]}
        />
      </div>
      {#if projects.length > 1}
        <div>
          <p class="mb-1 text-xs font-medium text-muted-foreground" aria-hidden="true">Project</p>
          <SelectField
            aria-label="Project"
            class="w-full max-md:h-11"
            value={value.project}
            onValueChange={(v) => emit({ project: v })}
            options={[{ value: '', label: 'All projects' }, ...projects.map((p) => ({ value: p.id, label: p.name }))]}
          />
        </div>
      {/if}
      <FilterChoices
        label="Activity"
        heading
        options={ACTIVITY}
        selected={[...(value.quiet ? ['quiet'] : []), ...(value.neverFired ? ['neverFired'] : [])]}
        onChange={(next) => emit({ quiet: next.includes('quiet'), neverFired: next.includes('neverFired') })}
      />
    </MoreFilters>
  </ListFilters>
  <FilterChips {chips} onClear={clear} />
</div>
