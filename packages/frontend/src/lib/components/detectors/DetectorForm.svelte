<!-- The fields of a detector that exists, in groups. It starts from what is stored each time it is drawn. -->
<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { Severity } from '@logtide/shared';
  import type { Detector, DetectorInput, TravelConfig, VolumeConfig } from '$lib/api/detectors';
  import { Input } from '$lib/components/ui/input';
  import ActionFields from './ActionFields.svelte';
  import TravelForm from './TravelForm.svelte';
  import VolumeForm from './VolumeForm.svelte';

  interface Props {
    organizationId: string;
    detector: Detector;
    projects: Array<{ id: string; name: string }>;
    /** The stored settings are at work, so they need no new trial. */
    trusted: boolean;
    /** What to save, null while something is missing. */
    input: DetectorInput | null;
    dirty: boolean;
    /** Whether exactly these settings have been tried. */
    tried: boolean;
    trying: boolean;
  }

  let {
    organizationId,
    detector,
    projects,
    trusted,
    input = $bindable(null),
    dirty = $bindable(false),
    tried = $bindable(false),
    trying = $bindable(false),
  }: Props = $props();

  // A refresh of the page must not wipe what is being typed.
  const start = untrack(() => detector);
  const travel = start.type === 'impossible_travel';
  const initial = start.config as unknown;

  let name = $state(start.name);
  let projectId = $state(start.projectId ?? '');
  let severity = $state<Severity>(start.severity);
  let opensIncident = $state(start.opensIncident);
  let channelIds = $state<string[]>([...start.channelIds]);
  let config = $state.raw<TravelConfig | VolumeConfig | null>(null);
  let fields = $state<{ trial: () => Promise<void> } | null>(null);

  const now = $derived(JSON.stringify([name, projectId, severity, opensIncident, channelIds, config]));
  // Taken once the fields have read the stored settings, as they write them.
  let first = $state<string | null>(null);
  onMount(() => {
    first = now;
  });

  $effect(() => {
    dirty = first !== null && now !== first;
    input =
      config && name.trim()
        ? {
            name: name.trim(),
            projectId: travel ? projectId || null : null,
            severity,
            opensIncident: travel && opensIncident,
            channelIds: [...channelIds],
            config,
          }
        : null;
  });

  export const trial = () => fields?.trial();
</script>

<div class="space-y-6">
  <section class="space-y-4" aria-labelledby="detector-watches">
    <h3 id="detector-watches" class="border-b pb-1 font-semibold">What it watches</h3>
    <label class="block space-y-1 text-sm md:w-80">
      <span>Name of the detector</span>
      <Input bind:value={name} maxlength={200} />
    </label>
    {#if travel}
      <TravelForm
        bind:this={fields}
        {organizationId}
        {projects}
        initial={initial as TravelConfig}
        {trusted}
        trialOutside
        bind:trying
        bind:projectId
        bind:config={config as TravelConfig | null}
        bind:tried
      />
    {:else}
      <VolumeForm bind:this={fields} {organizationId} initial={initial as VolumeConfig} {trusted} bind:trying bind:config={config as VolumeConfig | null} bind:tried />
    {/if}
  </section>
  <section class="space-y-4" aria-labelledby="detector-then">
    <h3 id="detector-then" class="border-b pb-1 font-semibold">What happens when it finds something</h3>
    <ActionFields type={start.type} bind:severity bind:opensIncident bind:channelIds />
  </section>
</div>
