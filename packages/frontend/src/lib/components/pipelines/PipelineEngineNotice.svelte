<script lang="ts">
  import { logPipelineAPI } from '$lib/api/log-pipeline';
  import { pipelinesNotApplied, engineLabel } from '$lib/utils/pipeline-engine';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';

  interface Props {
    organizationId: string | null;
  }

  let { organizationId }: Props = $props();
  let engine = $state<string | null>(null);

  $effect(() => {
    const orgId = organizationId;
    engine = null;
    if (!orgId) return;
    let cancelled = false;
    Promise.resolve()
      .then(() => logPipelineAPI.getStorageEngine(orgId))
      .then((value) => {
        if (!cancelled) engine = value;
      })
      .catch(() => {
        // No notice when the engine cannot be read.
      });
    return () => {
      cancelled = true;
    };
  });
</script>

{#if pipelinesNotApplied(engine)}
  <div
    class="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-sm"
    role="note"
    data-testid="pipeline-engine-notice"
  >
    <TriangleAlert class="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
    <p>
      This instance stores logs in {engineLabel(engine)}. Pipelines are not applied yet on this storage
      engine: pipelines you define here are saved, but they do not add fields to your logs.
    </p>
  </div>
{/if}
