<script lang="ts">
  import type { ErrorGroupIssue } from '@logtide/shared';
  import { untrack } from 'svelte';
  import { createErrorGroupIssue, getIssueDraft, type IssueDraft } from '$lib/api/error-issues';
  import { toastStore } from '$lib/stores/toast';
  import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
  } from '$lib/components/ui/dialog';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import { Textarea } from '$lib/components/ui/textarea';
  import * as Alert from '$lib/components/ui/alert';
  import Spinner from '$lib/components/Spinner.svelte';
  import { PROVIDERS } from '$lib/components/integrations/providers';

  interface Props {
    open: boolean;
    groupId: string;
    organizationId: string;
    /** Set when the person asks to try an unclear attempt again. */
    attempt?: string;
    /** The issue of the group changed, or may have. */
    onChanged: (issue?: ErrorGroupIssue) => void;
  }

  let { open = $bindable(), groupId, organizationId, attempt, onChanged }: Props = $props();

  let destination = $state<IssueDraft['destination']>(null);
  let title = $state('');
  let body = $state('');
  let loading = $state(false);
  let submitting = $state(false);
  let error = $state('');
  // Taken when the dialog opens: it never becomes a retry while open.
  let retrying = $state<string | undefined>(undefined);
  /** This dialog must not send again. */
  let sent = $state<{ link: string | null } | null>(null);
  let loadedFor = '';

  async function loadDraft() {
    loading = true;
    error = '';
    sent = null;
    destination = null;
    title = '';
    body = '';
    try {
      const draft = await getIssueDraft(groupId, organizationId);
      destination = draft.destination;
      title = draft.title;
      body = draft.body;
    } catch (err) {
      error = err instanceof Error ? err.message : 'Could not prepare the issue';
    } finally {
      loading = false;
    }
  }

  $effect(() => {
    if (!open) {
      loadedFor = '';
    } else if (loadedFor !== groupId) {
      loadedFor = groupId;
      retrying = untrack(() => attempt);
      void loadDraft();
    }
  });

  const canCreate = $derived(
    !!destination && !destination.needsReconnect && title.trim().length > 0 && !submitting && !loading && !sent
  );

  async function submit(e: Event) {
    e.preventDefault();
    if (!canCreate || !destination) return;
    submitting = true;
    error = '';
    try {
      const result = await createErrorGroupIssue(groupId, organizationId, {
        title,
        body,
        integrationId: destination.integrationId,
        destinationId: destination.destinationId,
        labels: destination.labels,
        issueTypeId: destination.issueTypeId,
        isPublic: destination.isPublic,
        attempt: retrying,
      });
      if (result.kind === 'created') {
        toastStore.success(`Issue ${result.issue.key} created`);
        onChanged(result.issue);
        open = false;
      } else if (result.kind === 'unknown') {
        toastStore.error('The tracker did not confirm the issue. Check it before trying again.');
        onChanged(result.issue);
        open = false;
      } else if (result.kind === 'unsaved') {
        error = result.error;
        sent = { link: result.issue.url };
        onChanged();
      } else if (result.kind === 'conflict' && result.destinationChanged) {
        // Show the new destination, keep the text as edited.
        destination = (await getIssueDraft(groupId, organizationId)).destination;
        error = result.error;
      } else if (result.kind === 'conflict' && result.issue) {
        toastStore.error(result.error);
        onChanged(result.issue);
        open = false;
      } else {
        error = result.error;
      }
    } catch (err) {
      const reason = err instanceof Error ? err.message : 'Failed to create the issue';
      error = `${reason}. It is not known whether the issue was created. Close this and check the issue before trying again.`;
      sent = { link: null };
      // The panel reads what really happened.
      onChanged();
    } finally {
      submitting = false;
    }
  }
</script>

<Dialog bind:open>
  <DialogContent class="max-h-[90vh] overflow-y-auto sm:max-w-[720px]">
    <DialogHeader>
      <DialogTitle>Create issue</DialogTitle>
      <DialogDescription>Only the title, the text and the labels shown here are sent.</DialogDescription>
    </DialogHeader>

    {#if loading}
      <div class="flex justify-center py-8"><Spinner size="md" /></div>
    {:else}
      <form onsubmit={submit} class="space-y-4">
        {#if destination}
          <div class="space-y-1 rounded-md border border-input p-3 text-sm">
            <p>
              Goes to {PROVIDERS[destination.provider].destination.toLowerCase()}
              <strong class="font-mono">{destination.name}</strong>
              on {PROVIDERS[destination.provider].label} ({destination.integrationName}){destination.issueTypeName
                ? `, as ${destination.issueTypeName}`
                : ''}.
            </p>
            {#if destination.labels.length > 0}
              <p class="text-muted-foreground">Labels: {destination.labels.join(', ')}</p>
            {/if}
          </div>
          {#if destination.isPublic}
            <Alert.Root variant="destructive">
              <Alert.Title>Public repository</Alert.Title>
              <Alert.Description>Anyone can read this issue. Check the text before creating it.</Alert.Description>
            </Alert.Root>
          {:else if destination.provider === 'github' && destination.isPublic === null}
            <p class="text-sm text-muted-foreground">
              Could not check whether this repository is public. Treat the text as public.
            </p>
          {/if}
          {#if retrying}
            <p class="text-sm" role="status">
              An earlier attempt may have created this issue. Check the tracker first: this can create a second one.
            </p>
          {/if}
          {#if destination.needsReconnect}
            <p class="text-sm text-destructive-text" role="alert">
              This integration needs to be connected again. Ask an owner or admin to do it in Settings, Integrations.
            </p>
          {/if}
        {:else if !error}
          <p class="text-sm" role="status">
            This project has no issue destination. An owner or admin can set one in
            <a class="text-primary-text hover:underline" href="/dashboard/settings/integrations">Settings, Integrations</a>.
          </p>
        {/if}

        {#if destination}
          <div class="space-y-2">
            <Label for="issue-title">Title</Label>
            <Input id="issue-title" bind:value={title} maxlength={255} disabled={submitting} />
          </div>
          <div class="space-y-2">
            <Label for="issue-body">Text</Label>
            <Textarea id="issue-body" bind:value={body} rows={16} maxlength={30000} class="font-mono text-xs md:text-xs" disabled={submitting} />
          </div>
        {/if}

        {#if error}
          <div class="text-sm text-destructive-text bg-destructive/10 p-3 rounded-md" role="alert">{error}</div>
          {#if sent?.link?.startsWith('https://')}
            <a class="break-all text-sm text-primary-text hover:underline" href={sent.link} target="_blank" rel="noopener noreferrer">
              {sent.link}
            </a>
          {/if}
        {/if}

        <DialogFooter>
          <Button type="button" variant="outline" onclick={() => (open = false)} disabled={submitting}>Cancel</Button>
          <Button type="submit" disabled={!canCreate}>{submitting ? 'Creating...' : 'Create issue'}</Button>
        </DialogFooter>
      </form>
    {/if}
  </DialogContent>
</Dialog>
