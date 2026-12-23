<!-- What a kind of detector sees and what it cannot, shown before it is switched on. -->
<script lang="ts">
  import { detectorsAPI, type DetectorType } from '$lib/api/detectors';
  import Eye from '@lucide/svelte/icons/eye';
  import EyeOff from '@lucide/svelte/icons/eye-off';
  import { KIND_TEXT } from './detector-text';

  let { type, organizationId, minDistanceKm = 500 }: { type: DetectorType; organizationId: string; minDistanceKm?: number } =
    $props();

  const text = $derived(KIND_TEXT[type]);
  let limits = $state('');

  $effect(() => {
    limits = '';
    if (type !== 'impossible_travel') return;
    detectorsAPI
      .definitions(organizationId)
      .then((res) => (limits = res.limits))
      .catch(() => (limits = 'The full list of limits could not be loaded. Reload before switching this on.'));
  });
</script>

<div class="grid gap-3 md:grid-cols-2">
  <section class="rounded-md border p-3 text-sm">
    <h3 class="flex items-center gap-2 font-medium"><Eye class="size-4" aria-hidden="true" />What it sees</h3>
    <p class="mt-1">{text.sees}</p>
    <p class="mt-2 text-muted-foreground">Needs: {text.needs}</p>
    <p class="mt-2 text-muted-foreground">When it fires: {text.fires}</p>
  </section>
  <section class="rounded-md border p-3 text-sm">
    <h3 class="flex items-center gap-2 font-medium"><EyeOff class="size-4" aria-hidden="true" />What it cannot see</h3>
    {#if limits}<p class="mt-1">{limits}</p>{/if}
    <ul class="mt-1 list-disc space-y-1 pl-5">
      {#each text.cannotSee as item (item)}<li>{item}</li>{/each}
      {#if type === 'impossible_travel'}
        <li>Sign-ins from places {minDistanceKm.toLocaleString('en-US')} km apart or less are not compared.</li>
      {/if}
    </ul>
  </section>
</div>
