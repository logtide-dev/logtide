<!-- Why a log volume detector may be noticing nothing. Nothing when all is well. -->
<script lang="ts">
  import type { VolumeStatus } from '$lib/api/detectors';
  import Notice from '$lib/components/app/Notice.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import type { CheckProblem } from './check-health';

  let { status, problem }: { status: VolumeStatus; problem: CheckProblem | null } = $props();
</script>

{#if problem}
  <Notice compact tone="warning" role="alert" class="mb-4">
    <p>{problem.text} Since <Timestamp value={problem.since} precision="minute" />.</p>
  </Notice>
{/if}
{#if status.unreadableSince}
  <Notice compact tone="danger" class="mb-4">
    <p>Log counts could not be read since <Timestamp value={status.unreadableSince} precision="minute" />. Nothing is judged meanwhile.</p>
  </Notice>
{/if}
{#if status.hold}
  <Notice compact tone="warning" class="mb-4">
    <p>
      Alerts are held back since <Timestamp value={status.hold.since} precision="minute" />:
      {status.hold.reason === 'ingestion'
        ? 'LogTide itself seems to have stopped receiving logs, so the silence of your services cannot be judged.'
        : `many services went silent together (${status.hold.services.join(', ')}), which points to one cause.`}
    </p>
  </Notice>
{/if}
