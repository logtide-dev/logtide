<script lang="ts">
  import Network from '@lucide/svelte/icons/network';
  import Server from '@lucide/svelte/icons/server';
  import User from '@lucide/svelte/icons/user';
  import type { EntityType } from '$lib/api/risk';

  let { type, class: className = 'size-4' }: { type: EntityType; class?: string } = $props();

  const ICONS = { ip: Network, host: Server, user: User };
  const Icon = $derived(ICONS[type]);
</script>

<Icon class="shrink-0 text-muted-foreground {className}" aria-hidden="true" />
