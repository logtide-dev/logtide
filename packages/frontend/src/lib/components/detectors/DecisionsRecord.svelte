<!-- Closed at the bottom: what was decided about addresses and places, an answer by hand, and forgetting a person. -->
<script lang="ts">
  import { untrack } from 'svelte';
  import { page } from '$app/state';
  import FoldSection from '$lib/components/app/FoldSection.svelte';
  import Pagination from '$lib/components/app/Pagination.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { scrollToPart } from '$lib/utils/scroll-to-part';
  import type { AddressDecision } from '$lib/api/detectors';
  import { CHOICES, DECISIONS, type Decisions } from './decisions.svelte';
  import { placeName } from './detector-text';

  let { decisions, canManage }: { decisions: Decisions; canManage: boolean } = $props();

  const PAGE_SIZE = 20;
  let pageNumber = $state(1);
  let open = $state(false);

  const current = $derived(Math.min(pageNumber, Math.max(1, Math.ceil(decisions.decided.length / PAGE_SIZE))));
  const answers = $derived(decisions.decided.length + decisions.confirmed.length);
  const note = $derived(
    answers === 0 ? 'Nothing decided yet' : `${answers.toLocaleString('en-US')} ${answers === 1 ? 'answer' : 'answers'} so far`,
  );

  // By hand: an address, or a pair from an alert (the link in a detection leads here with it filled in).
  let ip = $state('');
  let user = $state('');
  let from = $state({ country: '', city: '' });
  let to = $state({ country: '', city: '' });
  let erase = $state('');

  const split = (key: string | null) => {
    const i = key?.indexOf('/') ?? -1;
    return i > 0 ? { country: key!.slice(0, i).toUpperCase(), city: key!.slice(i + 1) } : { country: '', city: '' };
  };
  const placeOf = (p: { country: string; city: string }) => `${p.country.trim()}/${p.city.trim()}`.toLowerCase();
  const pairReady = $derived(!!(user.trim() && from.country && from.city && to.country && to.city));

  const search = $derived(page.url.search);
  $effect(() => {
    const q = new URLSearchParams(search);
    const asked = q.get('user');
    if (!asked || !canManage) return;
    untrack(() => {
      user = asked;
      from = split(q.get('a'));
      to = split(q.get('b'));
      open = true;
    });
    return scrollToPart('detector-known-place');
  });

  const ROWS = 'divide-y divide-border rounded-md border';
  const ROW = 'flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-1.5';
  const FORM = 'space-y-2 border-t pt-4 first:border-t-0 first:pt-0 scroll-mt-4 focus:outline-none';
</script>

<FoldSection id="detector-answers" title="Answers about addresses and people" {note} bind:open>
  <div class="space-y-4 text-sm">
    {#if decisions.decided.length > 0}
      <div class="space-y-2">
        <h3 class="font-medium">Addresses</h3>
        <ul class={ROWS} aria-label="Decided addresses">
          {#each decisions.decided.slice((current - 1) * PAGE_SIZE, current * PAGE_SIZE) as a (a.id)}
            <li class={ROW}>
              <span><span class="break-all font-mono">{a.ip}</span>: {DECISIONS[a.status as AddressDecision].label}</span>
              {#if canManage}
                <Button variant="ghost" size="sm" class="max-md:h-11" aria-label="Take back the decision on {a.ip}" onclick={() => decisions.takeBack(a)}>
                  Take back
                </Button>
              {/if}
            </li>
          {/each}
        </ul>
        <Pagination page={current} pageSize={PAGE_SIZE} total={decisions.decided.length} onPageChange={(p) => (pageNumber = p)} />
      </div>
    {/if}

    {#if decisions.confirmed.length > 0}
      <div class="space-y-2">
        <h3 class="font-medium">Known places</h3>
        <ul class={ROWS} aria-label="Known places">
          {#each decisions.confirmed as p (p.id)}
            {@const journey = `${placeName(p.places[0])} and ${placeName(p.places[1])}`}
            <li class={ROW}>
              <span>
                <span class="break-all font-medium">{p.userKey}</span>: {journey}{#if p.expiresAt}, until <Timestamp value={p.expiresAt} precision="minute" />{/if}
              </span>
              {#if canManage}
                <Button variant="ghost" size="sm" class="max-md:h-11" aria-label="Remove known place of {p.userKey}: {journey}" onclick={() => decisions.removePlace(p)}>
                  Remove
                </Button>
              {/if}
            </li>
          {/each}
        </ul>
      </div>
    {/if}

    {#if canManage}
      <form class={FORM} onsubmit={(e) => e.preventDefault()}>
        <h3 class="font-medium">Tell it what an address is</h3>
        <div class="flex flex-wrap items-end gap-2">
          <label class="space-y-1"><span>IP address</span><Input bind:value={ip} /></label>
          {#each CHOICES as choice (choice)}
            <Button type="button" variant="outline" class="max-md:h-11" disabled={!ip.trim()} onclick={() => decisions.decide(ip.trim(), choice)}>
              {DECISIONS[choice].button}
            </Button>
          {/each}
        </div>
      </form>
      <form id="detector-known-place" tabindex="-1" class={FORM} onsubmit={(e) => e.preventDefault()}>
        <h3 class="font-medium">Tell it that a journey is normal for somebody</h3>
        <p class="text-muted-foreground">Country as two letters and city as written in the detection, for example IT and Milan.</p>
        <div class="grid gap-2 md:grid-cols-5">
          <label class="space-y-1"><span>User</span><Input bind:value={user} /></label>
          <label class="space-y-1"><span>First country</span><Input bind:value={from.country} maxlength={2} /></label>
          <label class="space-y-1"><span>First city</span><Input bind:value={from.city} /></label>
          <label class="space-y-1"><span>Second country</span><Input bind:value={to.country} maxlength={2} /></label>
          <label class="space-y-1"><span>Second city</span><Input bind:value={to.city} /></label>
        </div>
        <Button type="button" variant="outline" class="max-md:h-11" disabled={!pairReady} onclick={() => decisions.confirmPlace(user.trim(), [placeOf(from), placeOf(to)])}>
          Known place
        </Button>
      </form>
      <form class={FORM} onsubmit={(e) => e.preventDefault()}>
        <h3 class="font-medium">Forget a person</h3>
        <p class="text-muted-foreground">Deletes the places of their sign-ins that this detector keeps.</p>
        <div class="flex flex-wrap items-end gap-2">
          <label class="space-y-1"><span>User to forget</span><Input bind:value={erase} /></label>
          <Button type="button" variant="outline" class="max-md:h-11" disabled={!erase.trim()} onclick={() => decisions.forget(erase.trim())}>Forget this user</Button>
        </div>
      </form>
    {:else if answers === 0}
      <p class="text-muted-foreground">Owners and admins answer when the detector asks what an address is.</p>
    {/if}
  </div>
</FoldSection>
