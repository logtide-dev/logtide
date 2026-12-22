<!--
  On an incident: the way to answer an impossible travel alert on its detector,
  with the user and the two places already filled in.
-->
<script lang="ts">
  import type { DetectionEvent } from '@logtide/shared';

  let { detections }: { detections: DetectionEvent[] } = $props();

  const MAX = 5;

  const links = $derived.by(() => {
    const found = new Map<string, { href: string; user: string }>();
    for (const d of detections) {
      const user = d.matchedFields?.travel_user;
      const pair = d.matchedFields?.pair;
      if (d.sourceKind !== 'detector' || typeof user !== 'string' || typeof pair !== 'string') continue;
      const [a, b] = pair.split('~');
      const params = new URLSearchParams({ user, a, b: b ?? '' });
      found.set(`${d.ruleId} ${user} ${pair}`, {
        href: `/dashboard/security/detectors/${d.ruleId}?${params}#decisions`,
        user,
      });
    }
    return [...found.values()].slice(0, MAX);
  });
</script>

{#if links.length > 0}
  <section class="mb-4 space-y-1 rounded-md border border-border bg-card p-3 text-sm" aria-label="Impossible travel">
    <p>Is this a VPN, an office, or how this person works? Tell the detector, so that it knows next time.</p>
    <ul>
      {#each links as link (link.href)}
        <li><a class="break-all underline underline-offset-2" href={link.href}>Answer for {link.user}</a></li>
      {/each}
    </ul>
  </section>
{/if}
