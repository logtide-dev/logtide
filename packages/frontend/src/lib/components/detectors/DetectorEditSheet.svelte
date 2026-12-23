<!-- The settings of a detector in a side panel: what it watches, its limits, what happens then. They are tried on the past and saved together. -->
<script lang="ts">
  import type { Detector, DetectorInput } from '$lib/api/detectors';
  import EditSheet from '$lib/components/app/EditSheet.svelte';
  import { Button } from '$lib/components/ui/button';
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import DetectorForm from './DetectorForm.svelte';

  interface Props {
    open: boolean;
    organizationId: string;
    detector: Detector;
    projects: Array<{ id: string; name: string }>;
    saving: boolean;
    onSave: (input: DetectorInput) => void;
    /** Saves the settings and starts it in Test. */
    onStart: (input: DetectorInput) => void;
  }

  let { open = $bindable(false), organizationId, detector, projects, saving, onSave, onStart }: Props = $props();

  let sheet = $state<ReturnType<typeof EditSheet> | null>(null);
  let form = $state<ReturnType<typeof DetectorForm> | null>(null);
  let input = $state.raw<DetectorInput | null>(null);
  let dirty = $state(false);
  let tried = $state(false);
  let trying = $state(false);

  /** Test or production: it is at work, so changes apply at once. */
  const live = $derived(detector.state === 'test' || detector.state === 'production');
  const travel = $derived(detector.type === 'impossible_travel');
  const hint = $derived.by(() => {
    if (tried || !input) return '';
    return live ? 'Try the changed settings on the past before saving.' : 'To start it in Test, first try these settings on the past.';
  });
</script>

<EditSheet
  bind:this={sheet}
  bind:open
  title="Settings of the detector"
  description="Try them on your past logs, then save. A trial stores and sends nothing."
  dirty={open && dirty}
  busy={saving}
  wide
>
  <DetectorForm bind:this={form} {organizationId} {detector} {projects} trusted={live} bind:input bind:dirty bind:tried bind:trying />

  {#snippet footer()}
    {#if hint}<p class="w-full text-sm text-muted-foreground">{hint}</p>{/if}
    {#if travel || !tried}
      <Button variant="outline" size="sm" class="max-md:h-11" disabled={!input || trying || saving} onclick={() => form?.trial()}>
        {trying ? 'Trying...' : travel ? 'Try on the last 30 days' : 'Try the chosen services on their past'}
      </Button>
    {/if}
    <div class="ml-auto flex flex-wrap gap-2">
      <Button variant="outline" size="sm" class="max-md:h-11" disabled={saving} onclick={() => sheet?.leave()}>Cancel</Button>
      <Button
        variant={live ? 'default' : 'outline'}
        size="sm"
        class="max-md:h-11"
        disabled={!input || !dirty || (live && !tried) || saving}
        onclick={() => input && onSave(input)}
        {@attach shortcutKey(PAGE_KEYS.save, 'Save settings')}
      >
        Save settings
      </Button>
      {#if !live}
        <Button size="sm" class="max-md:h-11" disabled={!input || !tried || saving} onclick={() => input && onStart(input)}>Start in Test</Button>
      {/if}
    </div>
  {/snippet}
</EditSheet>
