<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { SelectField } from '$lib/components/ui/select';
  import { MITRE_TACTICS, SIGMA_LEVELS } from '@logtide/shared';
  import { Input } from '$lib/components/ui/input';
  import { Button } from '$lib/components/ui/button';
  import { EMPTY_RULE_FILTERS, type RuleFilterValue } from './rule-filters';
  import { READINESS_STATES } from './readiness';
  import { isMobile } from '$lib/stores/media-query';
  import X from '@lucide/svelte/icons/x';
  import ListFilter from '@lucide/svelte/icons/list-filter';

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
  const SOURCES = [
    { value: 'custom', label: 'Custom' },
    { value: 'sigmahq', label: 'SigmaHQ' },
    { value: 'pack', label: 'Packs' },
    { value: 'repository', label: 'Repositories' },
  ];
  const ENABLED = [
    { value: 'all', label: 'All' },
    { value: 'true', label: 'Enabled' },
    { value: 'false', label: 'Disabled' },
  ] as const;
  const TACTICS = Object.entries(MITRE_TACTICS).map(([key, t]) => ({ key, name: t.name }));

  // The text box keeps its own copy so typing is not fought by URL round trips.
  let text = $state('');
  let timer: ReturnType<typeof setTimeout> | undefined;
  let lastEmitted = '';

  $effect(() => {
    // Follow external changes (Clear filters, back button) but not our own echo.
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

  function toggle(list: string[], item: string): string[] {
    return list.includes(item) ? list.filter((x) => x !== item) : [...list, item];
  }

  function emit(patch: Partial<RuleFilterValue>) {
    clearTimeout(timer);
    lastEmitted = text;
    onChange({ ...value, q: text, ...patch });
  }

  const active = $derived(
    value.q !== '' ||
      value.severity.length > 0 ||
      value.tactic.length > 0 ||
      value.source.length > 0 ||
      value.readiness.length > 0 ||
      value.project !== '' ||
      value.quiet ||
      value.neverFired ||
      value.enabled !== 'all',
  );

  // Phones keep the search visible and fold the rest behind a Filters button.
  let filtersOpen = $state(false);
  const filterCount = $derived(
    value.severity.length +
      value.tactic.length +
      value.source.length +
      value.readiness.length +
      (value.project ? 1 : 0) +
      (value.quiet ? 1 : 0) +
      (value.neverFired ? 1 : 0) +
      (value.enabled !== 'all' ? 1 : 0)
  );

  const chip =
    'inline-flex items-center rounded-full border px-2.5 py-1 text-xs font-medium max-md:h-9 max-md:px-3.5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring';
  const chipOn = 'border-primary bg-primary/10 text-foreground';
  const chipOff = 'border-border text-muted-foreground hover:text-foreground';
</script>

<div class="space-y-3">
  <div class="flex flex-wrap items-center gap-3">
    <div class="relative w-full max-w-xs max-md:max-w-none max-md:basis-full">
<Input
      {@attach shortcutKey(PAGE_KEYS.search, 'Search rules')} type="search"
      class="max-md:h-11"
      placeholder="Search rules"
      aria-label="Search rules"
      value={text}
      oninput={(e) => onInput((e.currentTarget as HTMLInputElement).value)}
    />
</div>
    {#if $isMobile}
      <Button
        variant="outline"
        class="h-11 w-full justify-start gap-2"
        aria-expanded={filtersOpen}
        onclick={() => (filtersOpen = !filtersOpen)}
      >
        <ListFilter class="size-4" aria-hidden="true" />
        <span>Filters</span>
        {#if filterCount > 0}
          <span
            data-testid="filters-count"
            class="rounded-full bg-primary px-1.5 text-xs font-medium tabular-nums text-primary-foreground"
            >{filterCount}</span
          >
        {/if}
      </Button>
    {/if}
    {#if !$isMobile || filtersOpen || filterCount > 0}
    <SelectField
      aria-label="MITRE tactic"
      class="h-10 w-auto max-md:h-11 max-md:w-full"
      value={value.tactic[0] ?? ''}
      onValueChange={(v) => emit({ tactic: v ? [v] : [] })}
      options={[{ value: '', label: 'All tactics' }, ...TACTICS.map((t) => ({ value: t.key, label: t.name }))]}
    />
    {#if projects.length > 1}
      <SelectField
        aria-label="Project"
        class="h-10 w-auto max-md:h-11 max-md:w-full"
        value={value.project}
        onValueChange={(v) => emit({ project: v })}
        options={[{ value: '', label: 'All projects' }, ...projects.map((p) => ({ value: p.id, label: p.name }))]}
      />
    {/if}
    {/if}
    {#if active}
      <Button
        variant="ghost"
        size="sm"
        class="max-md:h-11 max-md:w-full"
        onclick={() => {
          clearTimeout(timer);
          text = '';
          lastEmitted = '';
          onChange(EMPTY_RULE_FILTERS);
        }}
      >
        <X aria-hidden="true" />
        Clear filters
      </Button>
    {/if}
  </div>

  {#if !$isMobile || filtersOpen || filterCount > 0}
  <div class="flex flex-wrap items-center gap-x-6 gap-y-2 max-md:flex-col max-md:items-stretch max-md:gap-3">
    <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Severity">
      {#if $isMobile}<span class="w-full text-xs font-medium text-muted-foreground">Severity</span>{/if}
      {#each SIGMA_LEVELS as level (level)}
        <button
          type="button"
          class="{chip} {value.severity.includes(level) ? chipOn : chipOff}"
          aria-pressed={value.severity.includes(level)}
          onclick={() => emit({ severity: toggle(value.severity, level) })}
        >
          {SEVERITY_LABELS[level]}
        </button>
      {/each}
    </div>
    <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Source">
      {#if $isMobile}<span class="w-full text-xs font-medium text-muted-foreground">Source</span>{/if}
      {#each SOURCES as s (s.value)}
        <button
          type="button"
          class="{chip} {value.source.includes(s.value) ? chipOn : chipOff}"
          aria-pressed={value.source.includes(s.value)}
          onclick={() => emit({ source: toggle(value.source, s.value) })}
        >
          {s.label}
        </button>
      {/each}
    </div>
    <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Status">
      {#if $isMobile}<span class="w-full text-xs font-medium text-muted-foreground">Status</span>{/if}
      {#each ENABLED as e (e.value)}
        <button
          type="button"
          class="{chip} {value.enabled === e.value ? chipOn : chipOff}"
          aria-pressed={value.enabled === e.value}
          onclick={() => emit({ enabled: e.value })}
        >
          {e.label}
        </button>
      {/each}
    </div>
    <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Can it match">
      <span class="text-xs font-medium text-muted-foreground max-md:w-full">Can it match</span>
      {#each READINESS_STATES as s (s.value)}
        <button
          type="button"
          class="{chip} {value.readiness.includes(s.value) ? chipOn : chipOff}"
          aria-pressed={value.readiness.includes(s.value)}
          onclick={() => emit({ readiness: toggle(value.readiness, s.value) })}
        >
          {s.label}
        </button>
      {/each}
    </div>
    <div class="flex flex-wrap items-center gap-1.5" role="group" aria-label="Activity">
      {#if $isMobile}<span class="w-full text-xs font-medium text-muted-foreground">Activity</span>{/if}
      <button
        type="button"
        class="{chip} {value.quiet ? chipOn : chipOff}"
        aria-pressed={value.quiet}
        onclick={() => emit({ quiet: !value.quiet })}
      >
        Quiet
      </button>
      <button
        type="button"
        class="{chip} {value.neverFired ? chipOn : chipOff}"
        aria-pressed={value.neverFired}
        onclick={() => emit({ neverFired: !value.neverFired })}
      >
        Never fired
      </button>
    </div>
  </div>
  {/if}
</div>
