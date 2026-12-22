<!--
  What an impossible travel detector asks a person: what an address is, and
  whether a pair of places is normal for someone.
-->
<script lang="ts">
  import { tick, type Snippet } from 'svelte';
  import { page } from '$app/state';
  import { detectorsAPI, type AddressDecision, type DetectorAddress, type KnownPlace } from '$lib/api/detectors';
  import { toastStore } from '$lib/stores/toast';
  import { Button } from '$lib/components/ui/button';
  import { Skeleton } from '$lib/components/ui/skeleton';
  import * as DropdownMenu from '$lib/components/ui/dropdown-menu';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import { Input } from '$lib/components/ui/input';
  import Pagination from '$lib/components/app/Pagination.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { placeName } from './detector-text';

  interface Props {
    organizationId: string;
    detectorId: string;
    canManage: boolean;
    /** How many addresses wait, for the page to say at its top. */
    waiting?: number;
  }

  let { organizationId, detectorId, canManage, waiting = $bindable(0) }: Props = $props();

  const PAGE_SIZE = 20;

  const DECISIONS: Record<AddressDecision, { button: string; status: string; consequence: string; confirm: string }> = {
    office: {
      button: 'Office',
      status: 'Office',
      consequence:
        'It is a real place of your organization. Sign-ins from it are still compared with the others, and LogTide stops asking about it.',
      confirm: 'Mark as office',
    },
    vpn: {
      button: 'VPN or proxy',
      status: 'VPN or proxy',
      consequence:
        'Its place means nothing, so sign-ins from it are no longer compared. Someone attacking through it would not be seen by this detector.',
      confirm: 'Mark as VPN or proxy',
    },
    attack: {
      button: 'This was an attack',
      status: 'Attack',
      consequence:
        'Every later impossible journey that involves this address is treated as serious: it is filed under the user it touches and is never silenced. It does not block the address: do that where the sign-in happens.',
      confirm: 'Mark as attack',
    },
  };

  let addresses = $state<DetectorAddress[]>([]);
  let places = $state<KnownPlace[]>([]);
  let loading = $state(true);
  let error = $state('');
  let decidedPage = $state(1);
  let pendingPage = $state(1);

  const pending = $derived(addresses.filter((a) => a.status === 'pending'));
  const decided = $derived(addresses.filter((a) => a.status !== 'pending'));
  const proposed = $derived(places.filter((p) => p.status === 'proposed'));
  const confirmed = $derived(places.filter((p) => p.status === 'confirmed'));

  const slice = <T,>(list: T[], page: number) => list.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);

  async function load() {
    error = '';
    try {
      [addresses, places] = await Promise.all([
        detectorsAPI.addresses(organizationId, detectorId),
        detectorsAPI.knownPlaces(organizationId, detectorId),
      ]);
      waiting = addresses.filter((a) => a.status === 'pending').length;
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not load what waits for a decision';
    } finally {
      loading = false;
    }
  }

  let section = $state<HTMLElement | null>(null);
  $effect(() => {
    detectorId;
    load().then(async () => {
      await tick();
      if (page.url.hash === '#decisions') section?.scrollIntoView();
    });
  });

  // One dialog for every decision: what it will do is said before it is done.
  let dialog = $state<{ title: string; description: string; label: string; run: () => Promise<unknown> } | null>(null);
  let dialogOpen = $state(false);

  function ask(title: string, description: string, label: string, run: () => Promise<unknown>) {
    dialog = { title, description, label, run };
    dialogOpen = true;
  }

  async function confirm() {
    try {
      await dialog?.run();
      toastStore.success('Saved. It applies to sign-ins from now on.');
      await load();
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Could not save the decision');
      throw e;
    }
  }

  const decide = (ip: string, status: AddressDecision) =>
    ask(`${DECISIONS[status].status}: ${ip}`, DECISIONS[status].consequence, DECISIONS[status].confirm, () =>
      detectorsAPI.decideAddress(organizationId, detectorId, ip, status),
    );

  const confirmPair = (user: string, pair: [string, string]) =>
    ask(
      `Known place for ${user}`,
      `For 180 days, a journey between ${placeName(pair[0])} and ${placeName(pair[1])} by ${user} raises no alert, in either direction. A stolen password used from one of them would not be noticed.`,
      'Confirm known place',
      () => detectorsAPI.confirmPlace(organizationId, detectorId, user, pair),
    );

  // By hand: an address, or a pair from an alert (the incident links here with it filled in).
  let ip = $state('');
  const q = page.url.searchParams;
  const split = (key: string | null) => {
    const i = key?.indexOf('/') ?? -1;
    return i > 0 ? { country: key!.slice(0, i).toUpperCase(), city: key!.slice(i + 1) } : { country: '', city: '' };
  };
  let user = $state(q.get('user') ?? '');
  let from = $state(split(q.get('a')));
  let to = $state(split(q.get('b')));
  const placeOf = (p: { country: string; city: string }) => `${p.country.trim()}/${p.city.trim()}`.toLowerCase();
  const pairReady = $derived(!!(user.trim() && from.country && from.city && to.country && to.city));

  const notNow = (a: DetectorAddress) =>
    ask(`Not now: ${a.ip}`, 'Nothing is marked. The next alert asks again.', 'Set aside', () =>
      detectorsAPI.removeAddress(organizationId, detectorId, a.id),
    );

  const asSnippet = (s: unknown) => s as Snippet;
  const ROWS = 'divide-y divide-border rounded-md border text-sm';
  const ROW = 'flex flex-wrap items-center justify-between gap-x-3 gap-y-2 px-3 py-1.5';

  // Erasing a person.
  let erase = $state('');
</script>

{#snippet title()}
  <h2 class="font-medium">
    {pending.length > 0 ? `${pending.length.toLocaleString('en-US')} ${pending.length === 1 ? 'address waits' : 'addresses wait'} for your decision` : 'Decisions about addresses and places'}
  </h2>
{/snippet}

<div id="decisions" bind:this={section} class="scroll-mt-4">
<ListPanel
  label="Decisions"
  heading={asSnippet(title)}
  note={!canManage && (pending.length > 0 || proposed.length > 0) ? 'Only owners and admins can decide' : undefined}
>
  {#if loading}
    <div aria-busy="true"><span role="status" class="sr-only">Loading...</span><Skeleton class="w-full" height="3rem" /></div>
  {:else if error}
    <p role="alert" class="text-sm text-destructive-text">{error} <Button variant="link" onclick={load}>Retry</Button></p>
  {:else}
  <div class="space-y-4">
    {#if pending.length === 0}
      <p role="status" class="px-1 text-sm text-muted-foreground">No address waits for a decision.</p>
    {:else}
      <ul class={ROWS} aria-label="Addresses waiting for a decision">
        {#each slice(pending, pendingPage) as a (a.id)}
          <li class={ROW}>
            <span class="min-w-0">
              <span class="break-all font-mono font-medium">{a.ip}</span>
              <span class="block text-xs text-muted-foreground">
                {a.users > 1 ? `Used by ${a.users} users.` : 'Behind an impossible journey.'}
                Asked <Timestamp value={a.proposedAt} relative />.
                {#if a.incidentId}<a class="text-primary-text hover:underline" href="/dashboard/incidents/{a.incidentId}">Open the incident</a>{/if}
              </span>
            </span>
            {#if canManage}
              <DropdownMenu.Root>
                <DropdownMenu.Trigger>
                  {#snippet child({ props })}
                    <Button {...props} variant="outline" size="sm" class="max-md:h-11 max-md:w-full" aria-label="What is {a.ip}?">
                      What is it?
                      <ChevronDown class="opacity-50" aria-hidden="true" />
                    </Button>
                  {/snippet}
                </DropdownMenu.Trigger>
                <DropdownMenu.Content align="end" class="w-96 max-w-[calc(100vw-1rem)]">
                  {#each ['office', 'vpn', 'attack'] as const as status (status)}
                    <DropdownMenu.Item class="flex-col items-start gap-0.5" onclick={() => decide(a.ip, status)}>
                      <span class="font-medium">{DECISIONS[status].button}</span>
                      <span class="whitespace-normal text-xs text-muted-foreground">{DECISIONS[status].consequence}</span>
                    </DropdownMenu.Item>
                  {/each}
                  <DropdownMenu.Separator />
                  <DropdownMenu.Item class="flex-col items-start gap-0.5" onclick={() => notNow(a)}>
                    <span class="font-medium">Not now</span>
                    <span class="whitespace-normal text-xs text-muted-foreground">The question goes away, and the next alert asks it again.</span>
                  </DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Root>
            {/if}
          </li>
        {/each}
      </ul>
      <Pagination page={pendingPage} pageSize={PAGE_SIZE} total={pending.length} onPageChange={(p) => (pendingPage = p)} />
    {/if}

    {#if proposed.length > 0}
      <h3 class="text-sm font-medium">Pairs of places seen often</h3>
      <p class="text-sm text-muted-foreground">
        Seen on three days or more and always possible in the time. Nothing is excused by itself: confirm only if this is how the person works.
      </p>
      <ul class={ROWS}>
        {#each proposed.slice(0, PAGE_SIZE) as p (p.id)}
          <li class={ROW}>
            <span>
              <span class="break-all font-medium">{p.userKey}</span>: {placeName(p.places[0])} and {placeName(p.places[1])},
              on {p.seenDays.length} days.
            </span>
            {#if canManage}
              <Button variant="outline" size="sm" class="max-md:h-11" onclick={() => confirmPair(p.userKey, p.places)}>Known place</Button>
            {/if}
          </li>
        {/each}
      </ul>
      {#if proposed.length > PAGE_SIZE}<p class="text-sm text-muted-foreground">And {proposed.length - PAGE_SIZE} more.</p>{/if}
    {/if}

    {#if decided.length > 0}
      <h3 class="text-sm font-medium">Decided addresses</h3>
      <ul class={ROWS}>
        {#each slice(decided, decidedPage) as a (a.id)}
          <li class={ROW}>
            <span><span class="break-all font-mono">{a.ip}</span>: {DECISIONS[a.status as AddressDecision].status}</span>
            {#if canManage}
              <Button
                variant="ghost"
                size="sm"
                class="max-md:h-11"
                aria-label="Take back the decision on {a.ip}"
                onclick={() => ask(`Take back: ${a.ip}`, 'The address is judged like any other again.', 'Take back', () => detectorsAPI.removeAddress(organizationId, detectorId, a.id))}
              >
                Take back
              </Button>
            {/if}
          </li>
        {/each}
      </ul>
      <Pagination page={decidedPage} pageSize={PAGE_SIZE} total={decided.length} onPageChange={(p) => (decidedPage = p)} />
    {/if}

    {#if confirmed.length > 0}
      <h3 class="text-sm font-medium">Known places</h3>
      <ul class={ROWS}>
        {#each confirmed as p (p.id)}
          <li class={ROW}>
            <span>
              <span class="break-all font-medium">{p.userKey}</span>: {placeName(p.places[0])} and {placeName(p.places[1])}
              {#if p.expiresAt}, until <Timestamp value={p.expiresAt} precision="minute" />{/if}
            </span>
            {#if canManage}
              <Button
                variant="ghost"
                size="sm"
                class="max-md:h-11"
                aria-label="Remove known place of {p.userKey}: {placeName(p.places[0])} and {placeName(p.places[1])}"
                onclick={() => ask('Remove known place', 'This journey can raise an alert again.', 'Remove', () => detectorsAPI.removePlace(organizationId, detectorId, p.id))}
              >
                Remove
              </Button>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}

    {#if canManage}
      <details class="rounded-md border px-3 py-2 text-sm" open={!!q.get('user')}>
        <summary class="cursor-pointer font-medium">Answer by hand, or forget a person</summary>
        <form class="mt-3 flex flex-wrap items-end gap-2" onsubmit={(e) => e.preventDefault()}>
          <label class="space-y-1">
            <span>An IP address</span>
            <Input bind:value={ip} />
          </label>
          {#each ['office', 'vpn', 'attack'] as const as status (status)}
            <Button type="button" variant="outline" size="sm" class="max-md:h-11" disabled={!ip.trim()} onclick={() => decide(ip.trim(), status)}>
              {DECISIONS[status].button}
            </Button>
          {/each}
        </form>
        <form class="mt-4 space-y-2" onsubmit={(e) => e.preventDefault()}>
          <p class="font-medium">A known place, from an alert</p>
          <p class="text-muted-foreground">Country as two letters and city as written in the alert, for example IT and Milan.</p>
          <div class="grid gap-2 md:grid-cols-5">
            <label class="space-y-1"><span>User</span><Input bind:value={user} /></label>
            <label class="space-y-1"><span>First country</span><Input bind:value={from.country} maxlength={2} /></label>
            <label class="space-y-1"><span>First city</span><Input bind:value={from.city} /></label>
            <label class="space-y-1"><span>Second country</span><Input bind:value={to.country} maxlength={2} /></label>
            <label class="space-y-1"><span>Second city</span><Input bind:value={to.city} /></label>
          </div>
          <Button type="button" variant="outline" size="sm" class="max-md:h-11" disabled={!pairReady} onclick={() => confirmPair(user.trim(), [placeOf(from), placeOf(to)])}>
            Known place
          </Button>
        </form>
        <form class="mt-4 flex flex-wrap items-end gap-2" onsubmit={(e) => e.preventDefault()}>
          <label class="space-y-1">
            <span>Forget what is stored about a user</span>
            <Input bind:value={erase} />
          </label>
          <Button
            type="button"
            variant="outline"
            size="sm"
            class="max-md:h-11"
            disabled={!erase.trim()}
            onclick={() => ask(`Forget ${erase.trim()}`, 'Deletes the stored places of their sign-ins and their known places. Detections and incidents stay until your retention removes them. It cannot be undone.', 'Delete what is stored', () => detectorsAPI.eraseUser(organizationId, detectorId, erase.trim()))}
          >
            Forget this user
          </Button>
        </form>
      </details>
    {/if}
  </div>
  {/if}
</ListPanel>
</div>

<ConfirmDialog
  bind:open={dialogOpen}
  title={dialog?.title ?? ''}
  description={dialog?.description}
  confirmLabel={dialog?.label ?? 'Confirm'}
  destructive={false}
  onConfirm={confirm}
/>
