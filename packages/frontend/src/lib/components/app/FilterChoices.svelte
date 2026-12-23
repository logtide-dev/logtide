<!-- Several choices of one filter, as checkboxes under its name. -->
<script lang="ts">
  import { Checkbox } from '$lib/components/ui/checkbox';

  interface Props {
    label: string;
    /** Shows the name above the choices; otherwise it is only for screen readers. */
    heading?: boolean;
    options: { value: string; label: string; hint?: string }[];
    selected: string[];
    /** The new choice, in the order of the options. */
    onChange: (next: string[]) => void;
  }

  let { label, heading = false, options, selected, onChange }: Props = $props();

  const toggle = (value: string, on: boolean) =>
    onChange(options.map((o) => o.value).filter((v) => (v === value ? on : selected.includes(v))));
</script>

<div role="group" aria-label={label} class="flex flex-col">
  {#if heading}<p class="mb-1 text-xs font-medium text-muted-foreground" aria-hidden="true">{label}</p>{/if}
  {#each options as option (option.value)}
    <label class="flex cursor-pointer items-center gap-2 rounded-sm px-2 py-1.5 text-sm hover:bg-accent max-md:min-h-11" title={option.hint}>
      <Checkbox checked={selected.includes(option.value)} onCheckedChange={(v) => toggle(option.value, v === true)} />
      {option.label}
    </label>
  {/each}
</div>
