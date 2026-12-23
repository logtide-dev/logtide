<!-- What a detector asks a person, first of all on its page: a notice each, with the answers as buttons. Nothing when nothing waits. -->
<script lang="ts">
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import Notice from '$lib/components/app/Notice.svelte';
  import Pagination from '$lib/components/app/Pagination.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Button } from '$lib/components/ui/button';
  import Bell from '@lucide/svelte/icons/bell';
  import Route from '@lucide/svelte/icons/route';
  import { CHOICES, DECISIONS, type Decisions } from './decisions.svelte';
  import { placeName } from './detector-text';

  let { decisions, canManage }: { decisions: Decisions; canManage: boolean } = $props();

  const FEW = 3;
  const PAGE_SIZE = 20;
  let all = $state(false);
  let pageNumber = $state(1);

  const waiting = $derived([
    ...decisions.pending.map((address) => ({ id: address.id, address, place: null })),
    ...decisions.proposed.map((place) => ({ id: place.id, address: null, place })),
  ]);
  // The last answer of the last page leaves it empty.
  const current = $derived(Math.min(pageNumber, Math.max(1, Math.ceil(waiting.length / PAGE_SIZE))));
  const shown = $derived(all ? waiting.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE) : waiting.slice(0, FEW));
</script>

{#if decisions.error}
  <Notice compact tone="danger" class="mb-4" title="Could not load what waits for a decision" text={decisions.error}>
    {#snippet actions()}<Button size="sm" variant="outline" class="max-md:h-11" onclick={decisions.load}>Retry</Button>{/snippet}
  </Notice>
{:else if waiting.length > 0}
  <section id="decisions" aria-label="Waiting for a decision" class="mb-4 scroll-mt-4 space-y-2">
    {#each shown as item (item.id)}
      {#if item.address}
        {@const a = item.address}
        <Notice compact tone="warning" icon={Bell} role="group" aria-label="What is {a.ip}?" title="What is {a.ip}?">
          <p>
            {a.users > 1 ? `Used by ${a.users.toLocaleString('en-US')} users.` : 'It is behind an impossible journey.'}
            Asked <Timestamp value={a.proposedAt} relative />.
            {#if !canManage}Only owners and admins can decide.{/if}
          </p>
          {#snippet actions()}
            {#if a.incidentId}
              <Button size="sm" variant="ghost" class="max-md:h-11" href="/dashboard/incidents/{a.incidentId}">Open incident</Button>
            {/if}
            {#if canManage}
              {#each CHOICES as choice (choice)}
                <Button size="sm" variant="outline" class="max-md:h-11" aria-label="{DECISIONS[choice].button}: {a.ip}" onclick={() => decisions.decide(a.ip, choice)}>
                  {DECISIONS[choice].button}
                </Button>
              {/each}
              <Button size="sm" variant="ghost" class="max-md:h-11" aria-label="Not now: {a.ip}" onclick={() => decisions.notNow(a)}>Not now</Button>
            {/if}
          {/snippet}
        </Notice>
      {:else if item.place}
        {@const p = item.place}
        {@const journey = `${placeName(p.places[0])} and ${placeName(p.places[1])}`}
        <Notice compact icon={Route} role="group" aria-label="{p.userKey} between {journey}" title="Is it normal for {p.userKey} to be in {journey}?">
          <p>
            Seen on {p.seenDays.length} days, always possible in the time. Confirm only if this is how the person works.
            {#if !canManage}Only owners and admins can decide.{/if}
          </p>
          {#snippet actions()}
            {#if canManage}
              <Button size="sm" variant="outline" class="max-md:h-11" aria-label="Known place: {p.userKey}, {journey}" onclick={() => decisions.confirmPlace(p.userKey, p.places)}>
                Known place
              </Button>
            {/if}
          {/snippet}
        </Notice>
      {/if}
    {/each}
    {#if all}
      <Pagination page={current} pageSize={PAGE_SIZE} total={waiting.length} onPageChange={(p) => (pageNumber = p)} />
    {:else if waiting.length > FEW}
      <Button variant="ghost" size="sm" class="max-md:h-11" onclick={() => (all = true)}>
        Show all {waiting.length.toLocaleString('en-US')} that wait
      </Button>
    {/if}
  </section>
{/if}

<ConfirmDialog
  bind:open={decisions.asking}
  title={decisions.question?.title ?? ''}
  description={decisions.question?.description}
  confirmLabel={decisions.question?.label ?? 'Confirm'}
  destructive={false}
  onConfirm={decisions.confirm}
/>
