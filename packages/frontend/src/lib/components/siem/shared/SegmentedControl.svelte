<!--
  A choice between a few views of the same card. Flat and outlined, so that it does not look like
  the tabs of the section, which are pages. With many choices it becomes a select on a phone.
-->
<script lang="ts" generics="T extends string">
  import { SelectField } from '$lib/components/ui/select';
  import { isMobile } from '$lib/stores/media-query';

  interface Props {
    /** Accessible name of the choice. */
    label: string;
    options: Array<{ value: T; label: string }>;
    value: T;
    onChange: (value: T) => void;
  }

  let { label, options, value, onChange }: Props = $props();
</script>

{#if $isMobile && options.length > 3}
  <SelectField aria-label={label} class="h-11 w-full" {value} {options} onValueChange={(v) => onChange(v as T)} />
{:else}
  <div role="group" aria-label={label} class="inline-flex max-w-full divide-x divide-border overflow-hidden rounded-md border bg-background max-md:w-full">
    {#each options as option (option.value)}
      <button
        type="button"
        aria-pressed={option.value === value}
        class="h-8 whitespace-nowrap px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring max-md:h-11 max-md:flex-1
          {option.value === value ? 'bg-primary/10 font-medium text-primary-text' : 'text-muted-foreground hover:bg-accent hover:text-foreground'}"
        onclick={() => option.value !== value && onChange(option.value)}
      >
        {option.label}
      </button>
    {/each}
  </div>
{/if}
