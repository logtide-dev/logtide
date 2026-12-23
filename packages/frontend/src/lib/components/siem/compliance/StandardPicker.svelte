<!-- Which standard the report is about: its name and what it is, for somebody who may know only the name. -->
<script lang="ts">
  import { COMPLIANCE_FRAMEWORKS, type ComplianceFrameworkId } from '@logtide/shared';
  import { STANDARDS } from './standards';

  interface Props {
    value: ComplianceFrameworkId;
    onChange: (id: ComplianceFrameworkId) => void;
  }

  let { value, onChange }: Props = $props();

  const sentence = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
</script>

<fieldset class="min-w-0 print:hidden">
  <legend class="mb-2 text-sm font-medium">Choose the standard</legend>
  <div class="grid gap-2 md:grid-cols-3 xl:grid-cols-5">
    {#each COMPLIANCE_FRAMEWORKS as framework (framework.id)}
      <label
        class="flex cursor-pointer items-start gap-2 rounded-lg border p-3 text-sm focus-within:ring-2 focus-within:ring-ring
          {framework.id === value ? 'border-primary bg-primary/5' : 'bg-card hover:bg-accent'}"
      >
        <input
          type="radio"
          name="compliance-standard"
          class="mt-0.5 focus-visible:outline-none"
          value={framework.id}
          checked={framework.id === value}
          aria-describedby="standard-{framework.id}"
          onchange={() => onChange(framework.id)}
        />
        <span class="min-w-0">
          <span class="block font-medium">{framework.name}</span>
          <span id="standard-{framework.id}" class="block text-xs text-muted-foreground">{sentence(STANDARDS[framework.id].about)}</span>
        </span>
      </label>
    {/each}
  </div>
</fieldset>
