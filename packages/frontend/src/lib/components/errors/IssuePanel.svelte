<!-- The issue of one error group: create, link, check and unlink. -->
<script lang="ts">
  import type { ErrorGroupIssue } from '@logtide/shared';
  import { untrack } from 'svelte';
  import { getErrorGroupIssue, linkErrorGroupIssue, unlinkErrorGroupIssue } from '$lib/api/error-issues';
  import { toastStore } from '$lib/stores/toast';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import CreateIssueDialog from './CreateIssueDialog.svelte';
  import IssueBadge from './IssueBadge.svelte';

  let { groupId, organizationId }: { groupId: string; organizationId: string } = $props();

  let issue = $state<ErrorGroupIssue | null>(null);
  let loaded = $state(false);
  let dialogOpen = $state(false);
  let linking = $state(false);
  let url = $state('');
  let busy = $state(false);
  let error = $state('');
  let confirmUnlink = $state(false);

  async function load() {
    const id = groupId;
    try {
      const result = await getErrorGroupIssue(id, organizationId);
      if (id !== groupId) return;
      issue = result;
      loaded = true;
      error = '';
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not load the issue';
    }
  }

  $effect(() => {
    void groupId;
    void organizationId;
    untrack(() => {
      issue = null;
      loaded = false;
      linking = false;
      url = '';
      void load();
    });
  });

  function changed(next?: ErrorGroupIssue) {
    if (next) issue = next;
    else void load();
  }

  async function link(e: Event) {
    e.preventDefault();
    if (!url.trim() || busy) return;
    busy = true;
    error = '';
    try {
      issue = await linkErrorGroupIssue(groupId, organizationId, url.trim());
      linking = false;
      url = '';
      toastStore.success('Issue linked');
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not link the issue';
    } finally {
      busy = false;
    }
  }

  async function unlink() {
    try {
      await unlinkErrorGroupIssue(groupId, organizationId);
      issue = null;
    } catch (err) {
      toastStore.error(err instanceof Error ? err.message : 'Could not unlink the issue');
      void load();
    } finally {
      confirmUnlink = false;
    }
  }
</script>

<div class="mb-4 space-y-3 rounded-lg border border-border bg-card p-4">
  <div class="flex flex-wrap items-center gap-2">
    <h2 class="mr-auto text-sm font-semibold">Issue</h2>
    {#if issue}
      <IssueBadge {issue} />
    {/if}
    {#if loaded && !issue}
      <Button size="sm" onclick={() => (dialogOpen = true)}>Create issue</Button>
      <Button size="sm" variant="outline" onclick={() => (linking = !linking)}>Link existing</Button>
    {:else if issue?.state === 'linked'}
      <Button size="sm" variant="ghost" onclick={() => (confirmUnlink = true)}>Unlink</Button>
    {:else if issue?.state === 'creating'}
      <Button size="sm" variant="outline" onclick={load}>Refresh</Button>
    {/if}
  </div>

  {#if issue?.state === 'needs_check'}
    <p class="text-sm" role="status">
      It is not known whether the issue was created{issue.destinationName ? ` in ${issue.destinationName}` : ''}. Look
      there first: trying again can create a second one.
    </p>
    <div class="flex flex-wrap gap-2">
      <Button size="sm" variant="outline" onclick={() => (linking = !linking)}>Link existing</Button>
      <Button size="sm" variant="outline" onclick={() => (dialogOpen = true)}>Try again</Button>
      <Button size="sm" variant="ghost" onclick={() => (confirmUnlink = true)}>Discard</Button>
    </div>
  {/if}

  {#if linking && issue?.state !== 'linked'}
    <form onsubmit={link} class="flex flex-wrap gap-2">
      <Input
        class="min-w-0 flex-1"
        aria-label="Link of the issue"
        placeholder="Paste the link of the issue"
        bind:value={url}
        disabled={busy}
      />
      <Button type="submit" size="sm" disabled={busy || !url.trim()}>Link</Button>
    </form>
  {/if}

  {#if error}
    <p class="text-sm text-destructive-text" role="alert">{error}</p>
  {/if}
</div>

<CreateIssueDialog
  bind:open={dialogOpen}
  {groupId}
  {organizationId}
  attempt={issue?.state === 'needs_check' ? issue.attempt : undefined}
  onChanged={changed}
/>

<ConfirmDialog
  bind:open={confirmUnlink}
  title={issue?.state === 'needs_check' ? 'Discard this attempt' : 'Unlink issue'}
  description="LogTide forgets the issue. Nothing changes in the tracker."
  confirmLabel={issue?.state === 'needs_check' ? 'Discard' : 'Unlink'}
  onConfirm={unlink}
/>
