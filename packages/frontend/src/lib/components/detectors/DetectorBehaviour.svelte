<!-- The settings of a detector, to be read: a line each, and its exceptions. They are changed in the side panel. -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { Detector } from '$lib/api/detectors';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import { Button } from '$lib/components/ui/button';
  import DetectorExceptions from './DetectorExceptions.svelte';
  import { settingsInWords } from './detector-text';

  interface Props {
    organizationId: string;
    detector: Detector;
    projects: Array<{ id: string; name: string }>;
    canManage: boolean;
    /** The form for a new exception. */
    adding: boolean;
    onEdit: () => void;
  }

  let { organizationId, detector, projects, canManage, adding = $bindable(false), onEdit }: Props = $props();

  const project = $derived(
    detector.projectId ? (projects.find((p) => p.id === detector.projectId)?.name ?? 'one project') : 'all projects',
  );
  const words = $derived(settingsInWords(detector, project));
  let exceptions = $state<number | null>(null);
  const detectorId = $derived(detector.id);
  const asSnippet = (s: unknown) => s as Snippet;
</script>

{#snippet title()}<h2 class="font-medium">How it behaves</h2>{/snippet}
{#snippet edit()}<Button variant="outline" size="sm" class="max-md:h-11" onclick={onEdit}>Edit</Button>{/snippet}

<ListPanel
  label="How it behaves"
  heading={asSnippet(title)}
  note={canManage ? undefined : 'Only owners and admins can change detectors.'}
  controls={canManage ? asSnippet(edit) : undefined}
>
  <div class="space-y-3 text-sm">
    <dl class="grid gap-x-4 gap-y-1.5 sm:grid-cols-[8rem_minmax(0,1fr)] [&_dd]:min-w-0 [&_dd]:break-words [&_dd]:max-sm:mb-1.5 [&_dt]:text-muted-foreground">
      <dt>Watches</dt>
      <dd>{words.watches}</dd>
      <dt>Notices</dt>
      <dd>{words.limits}</dd>
      <dt>Then</dt>
      <dd>{words.then}</dd>
      <dt>Exceptions</dt>
      <dd>
        {#if exceptions}{exceptions.toLocaleString('en-US')}: what fits one is skipped.{:else if exceptions === 0}None: everything it finds counts.{:else}Not read yet.{/if}
      </dd>
    </dl>
    {#key detectorId}
      <DetectorExceptions {organizationId} {detector} {canManage} bind:adding bind:count={exceptions} />
    {/key}
  </div>
</ListPanel>
