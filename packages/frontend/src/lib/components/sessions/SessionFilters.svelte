<script lang="ts">
  import { SelectField } from '$lib/components/ui/select';
  import ListFilters from '$lib/components/app/ListFilters.svelte';
  import ListSearch from '$lib/components/app/ListSearch.svelte';

  interface Props {
    service: string;
    /** '1' sessions with errors, '0' without, '' any. */
    errors: '' | '0' | '1';
    onChange: (patch: { service?: string; errors?: '' | '0' | '1' }) => void;
  }

  let { service, errors, onChange }: Props = $props();

  let draft = $state('');
  $effect(() => {
    draft = service;
  });

  function commitService() {
    const next = draft.trim();
    if (next !== service) onChange({ service: next });
  }
</script>

<ListFilters>
  <ListSearch
    label="Service"
    placeholder="Service name, Enter"
    bind:value={draft}
    onblur={commitService}
    onkeydown={(e) => {
      if (e.key === 'Enter') commitService();
    }}
  />
  <SelectField
    aria-label="Errors"
    class="w-44 max-md:h-11 max-md:w-full"
    value={errors}
    onValueChange={(v) => onChange({ errors: v as '' | '0' | '1' })}
    options={[
      { value: '', label: 'All sessions' },
      { value: '1', label: 'With errors' },
      { value: '0', label: 'Without errors' },
    ]}
  />
</ListFilters>
