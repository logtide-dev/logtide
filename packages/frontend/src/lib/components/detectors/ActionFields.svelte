<!-- What happens when a detector fires. -->
<script lang="ts">
  import type { Severity } from '@logtide/shared';
  import type { DetectorType } from '$lib/api/detectors';
  import { Label } from '$lib/components/ui/label';
  import { Checkbox } from '$lib/components/ui/checkbox';
  import { SelectField } from '$lib/components/ui/select';
  import ChannelSelector from '$lib/components/notification-channels/ChannelSelector.svelte';

  interface Props {
    type: DetectorType;
    severity: Severity;
    opensIncident: boolean;
    channelIds: string[];
  }

  let {
    type,
    severity = $bindable(),
    opensIncident = $bindable(),
    channelIds = $bindable(),
  }: Props = $props();

  const uid = $props.id();
</script>

<div class="space-y-3">
  <div class="space-y-1">
    <Label for="{uid}-severity">Severity of what it finds</Label>
    <SelectField
      id="{uid}-severity"
      class="w-full md:w-60"
      bind:value={severity}
      options={[
        { value: 'informational', label: 'Info' },
        { value: 'low', label: 'Low' },
        { value: 'medium', label: 'Medium' },
        { value: 'high', label: 'High' },
        { value: 'critical', label: 'Critical' },
      ]}
    />
  </div>
  {#if type === 'impossible_travel'}
    <div class="flex items-center gap-2">
      <Checkbox id="{uid}-incident" bind:checked={opensIncident} />
      <Label for="{uid}-incident">Open a security incident (in Production)</Label>
    </div>
  {/if}
  <div class="space-y-1">
    <span class="text-sm font-medium">Destinations to tell (in Production)</span>
    <ChannelSelector selectedIds={channelIds} onSelectionChange={(ids) => (channelIds = ids)} />
    {#if type === 'log_volume'}
      <p class="text-sm text-muted-foreground">
        Owners and admins always get an in-app notice. With no destination chosen, the alert destinations of the organization are
        told, or owners and admins by email if there are none.
      </p>
    {/if}
  </div>
</div>
