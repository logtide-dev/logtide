<script lang="ts">
  import type { VersionCheckResult } from '$lib/api/admin';
  import { formatTimestamp } from '$lib/utils/datetime';
  import ArrowUpCircle from '@lucide/svelte/icons/arrow-up-circle';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import Notice from '$lib/components/app/Notice.svelte';
  import { Button } from '$lib/components/ui/button';

  interface Props {
    version: VersionCheckResult | null;
    /** True when the request itself failed (as opposed to GitHub being unreachable). */
    failed?: boolean;
  }

  let { version, failed = false }: Props = $props();

  const target = $derived(
    version ? (version.channel === 'beta' ? (version.latestBeta ?? version.latestStable) : version.latestStable) : null,
  );
  const reachable = $derived(!!version && (version.latestStable !== null || version.latestBeta !== null));
  const updateAvailable = $derived(reachable && !!version?.updateAvailable && !!target);
</script>

{#if !version && failed}
  <Notice compact data-testid="version-banner" text="Version check unavailable." />
{:else if version && !reachable}
  <Notice compact data-testid="version-banner">
    Version check unavailable (could not reach GitHub). Running <span class="font-mono">v{version.currentVersion}</span>.
  </Notice>
{:else if version && updateAvailable && target}
  <Notice compact tone="warning" icon={ArrowUpCircle} title="Update available" data-testid="version-banner">
    <span class="font-mono text-xs">v{version.currentVersion} to v{target.version}</span>
    <span class="text-xs">{target.name}{target.prerelease ? ' (pre-release)' : ''}, {version.channel} channel</span>
    {#snippet actions()}
      <Button size="sm" variant="outline" class="h-8 max-md:h-11" href={target.url} target="_blank" rel="noopener noreferrer">
        View release
        <ExternalLink aria-hidden="true" />
      </Button>
    {/snippet}
  </Notice>
{:else if version}
  <Notice compact tone="success" title="Up to date" data-testid="version-banner">
    <span class="font-mono text-xs">v{version.currentVersion}</span>
    <span class="text-xs">{version.channel} channel, checked {formatTimestamp(version.checkedAt, { precision: 'minute' })}</span>
  </Notice>
{/if}
