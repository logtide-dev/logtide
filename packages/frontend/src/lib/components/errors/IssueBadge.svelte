<!-- The issue of an error group: number and state, linking to the tracker. -->
<script lang="ts">
  import type { ErrorGroupIssue } from '@logtide/shared';
  import { Badge } from '$lib/components/ui/badge';

  interface Props {
    issue: ErrorGroupIssue;
    /** false inside another link. */
    link?: boolean;
  }

  let { issue, link = true }: Props = $props();

  const label = $derived(
    issue.state === 'linked'
      ? `${issue.key}${issue.issueState ? ` ${issue.issueState === 'open' ? 'Open' : 'Closed'}` : ''}`
      : issue.state === 'creating'
        ? 'Creating issue'
        : 'Issue to check'
  );
  const href = $derived(issue.state === 'linked' && issue.url?.startsWith('https://') ? issue.url : null);
</script>

{#if href && link}
  <a
    {href}
    target="_blank"
    rel="noopener noreferrer"
    class="rounded-full focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
    aria-label="Issue {label}, opens the tracker"
  >
    <Badge variant="outline" class="font-mono font-normal hover:underline">{label}</Badge>
  </a>
{:else}
  <Badge variant="outline" class="font-mono font-normal">{label}</Badge>
{/if}
