<script lang="ts">
  import { untrack } from 'svelte';
  import type { ProxySuggestion } from '@logtide/shared';
  import { proxyAPI } from '$lib/api/sigma-tuning';
  import { toastStore } from '$lib/stores/toast';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import { Button } from '$lib/components/ui/button';
  import { Input } from '$lib/components/ui/input';
  import { Label } from '$lib/components/ui/label';
  import { Skeleton } from '$lib/components/ui/skeleton';

  interface Props {
    organizationId: string;
    /** Owners and admins change them; members only read. */
    canManage: boolean;
  }

  let { organizationId, canManage }: Props = $props();
  const uid = $props.id();

  let proxies = $state<string[]>([]);
  let suggestions = $state<ProxySuggestion[]>([]);
  let loading = $state(true);
  let error = $state('');
  let value = $state('');
  let saving = $state(false);
  let saveError = $state('');
  let sequence = 0;

  async function load(org: string) {
    const current = ++sequence;
    loading = true;
    error = '';
    try {
      const res = await proxyAPI.get(org);
      if (current !== sequence) return;
      proxies = res.proxyIps;
      suggestions = res.suggestedProxies ?? [];
    } catch (e) {
      if (current === sequence) error = e instanceof Error ? e.message : 'Could not load the proxies';
    } finally {
      if (current === sequence) loading = false;
    }
  }

  $effect(() => {
    const org = organizationId;
    untrack(() => void load(org));
  });

  async function save(next: string[], message: string): Promise<boolean> {
    if (saving) return false;
    saving = true;
    saveError = '';
    try {
      proxies = (await proxyAPI.save(organizationId, next)).proxyIps;
      suggestions = suggestions.filter((s) => !proxies.includes(s.entry));
      toastStore.success(message);
      return true;
    } catch (e) {
      saveError = e instanceof Error ? e.message : 'Could not save the proxies';
      return false;
    } finally {
      saving = false;
    }
  }

  async function add() {
    const entry = value.trim();
    if (!entry || proxies.includes(entry)) return;
    if (await save([...proxies, entry], 'Proxy added. It applies to new detections.')) value = '';
  }
</script>

<div class="space-y-4">
  <p class="max-w-prose text-sm text-muted-foreground">
    A load balancer, a CDN or an office NAT is not an attacker. For the addresses listed here LogTide looks at who came
    through them instead, in X-Forwarded-For and similar fields.
  </p>

  {#if loading}
    <div class="space-y-2" aria-busy="true">
      <span role="status" class="sr-only">Loading the proxies</span>
      {#each [1, 2, 3] as row (row)}<Skeleton height="2.5rem" width="100%" />{/each}
    </div>
  {:else if error}
    <EmptyState variant="error" title="Could not load the proxies" description={error}>
      {#snippet actions()}<Button variant="outline" size="sm" onclick={() => load(organizationId)}>Retry</Button>{/snippet}
    </EmptyState>
  {:else}
    {#if canManage && suggestions.length > 0}
      <section class="space-y-2" aria-label="Possible proxies">
        <h3 class="text-sm font-medium">Possible proxies</h3>
        <p class="max-w-prose text-sm text-muted-foreground">
          Many clients seem to come through these. Add one only if it is yours or your provider's: an attacker can make
          its own address look like a proxy, and would no longer be blamed.
        </p>
        <ul class="divide-y divide-border rounded-md border text-sm">
          {#each suggestions as s (s.entry)}
            <li class="flex flex-wrap items-center justify-between gap-3 px-3 py-1.5">
              <span class="min-w-0">
                <span class="break-all font-mono">{s.entry}</span>
                {#if s.provider}<span class="ml-1">({s.provider})</span>{/if}
                <span class="block text-muted-foreground">
                  {s.clients.toLocaleString('en-US')} clients in {s.detections.toLocaleString('en-US')}
                  {s.detections === 1 ? 'detection' : 'detections'} of the last 7 days
                </span>
              </span>
              <Button
                variant="outline"
                size="sm"
                class="max-md:h-11"
                disabled={saving}
                aria-label="Add {s.entry}"
                onclick={() => save([...proxies, s.entry], 'Proxy added. It applies to new detections.')}
              >
                Add
              </Button>
            </li>
          {/each}
        </ul>
      </section>
    {/if}

    <section class="space-y-2" aria-label="Proxies">
      <h3 class="text-sm font-medium">Proxies</h3>
      {#if proxies.length === 0}
        <p role="status" class="rounded-md border px-3 py-2.5 text-sm text-muted-foreground">None. Every address counts as a client of its own.</p>
      {:else}
        <ul class="divide-y divide-border rounded-md border text-sm">
          {#each proxies as entry (entry)}
            <li class="flex items-center justify-between gap-3 px-3 py-1.5">
              <span class="min-w-0 break-all font-mono">{entry}</span>
              {#if canManage}
                <Button
                  variant="ghost"
                  size="sm"
                  class="h-8 max-md:h-11"
                  disabled={saving}
                  aria-label="Remove {entry}"
                  onclick={() => save(proxies.filter((p) => p !== entry), 'Proxy removed')}
                >
                  Remove
                </Button>
              {/if}
            </li>
          {/each}
        </ul>
      {/if}
      {#if canManage}
        <form
          class="flex flex-wrap items-end gap-2"
          onsubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <div class="space-y-1">
            <Label for="{uid}-new">Address or range</Label>
            <Input id="{uid}-new" class="h-9 w-64 max-w-full font-mono max-md:h-11" placeholder="203.0.113.7 or 203.0.113.0/24" bind:value />
          </div>
          <Button type="submit" variant="outline" size="sm" class="max-md:h-11" disabled={!value.trim() || saving}>Add proxy</Button>
        </form>
      {/if}
      {#if saveError}<p role="alert" class="text-sm text-destructive-text">{saveError}</p>{/if}
    </section>
  {/if}
</div>
