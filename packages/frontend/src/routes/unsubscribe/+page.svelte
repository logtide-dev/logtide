<script lang="ts">
  import { onMount } from 'svelte';
  import { page } from '$app/state';
  import { digestsAPI } from '$lib/api/digests';
  import Button from '$lib/components/ui/button/button.svelte';
  import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '$lib/components/ui/card';
  import MailX from '@lucide/svelte/icons/mail-x';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import CircleAlert from '@lucide/svelte/icons/circle-alert';

  // The link only opens this page: the unsubscribe happens on the button, so
  // a mail scanner or link preview fetching the url cannot unsubscribe anyone.
  let status = $state<'ready' | 'working' | 'done' | 'error'>('ready');
  let maskedEmail = $state('');
  let errorMessage = $state('');
  let linkToken = $state<string | null>(null);

  onMount(() => {
    linkToken = page.url.searchParams.get('token');
    if (!linkToken) {
      status = 'error';
      errorMessage = 'This unsubscribe link is missing its token.';
    }
  });

  async function unsubscribe() {
    if (!linkToken || status === 'working') return;
    status = 'working';
    try {
      const result = await digestsAPI.unsubscribe(linkToken);
      maskedEmail = result.email;
      status = 'done';
    } catch (e) {
      status = 'error';
      errorMessage = e instanceof Error ? e.message : 'Invalid or expired unsubscribe link';
    }
  }
</script>

<svelte:head>
  <title>Unsubscribe - LogTide</title>
</svelte:head>

<div class="flex min-h-screen items-center justify-center bg-background px-4">
  <Card class="w-full max-w-md">
    <CardHeader class="text-center">
      <div class="mx-auto mb-2 flex h-12 w-12 items-center justify-center rounded-full bg-muted">
        {#if status === 'ready' || status === 'working'}
          <MailX class="h-6 w-6 text-muted-foreground" />
        {:else if status === 'done'}
          <CircleCheck class="h-6 w-6 text-green-600" />
        {:else}
          <CircleAlert class="h-6 w-6 text-destructive-text" />
        {/if}
      </div>
      <CardTitle>
        {#if status === 'ready'}
          Unsubscribe from digests
        {:else if status === 'working'}
          Unsubscribing...
        {:else if status === 'done'}
          You are unsubscribed
        {:else}
          Something went wrong
        {/if}
      </CardTitle>
      <CardDescription>
        {#if status === 'ready'}
          Stop receiving digest reports from this organization at this address.
        {:else if status === 'working'}
          One moment while we update your preferences.
        {:else if status === 'done'}
          {maskedEmail} will no longer receive digest reports from this organization.
        {:else}
          {errorMessage}
        {/if}
      </CardDescription>
    </CardHeader>
    <CardContent class="text-center text-sm text-muted-foreground">
      {#if status === 'ready' || status === 'working'}
        <Button variant="destructive" onclick={unsubscribe} disabled={status === 'working'}>
          {status === 'working' ? 'Unsubscribing...' : 'Unsubscribe'}
        </Button>
      {:else if status === 'done'}
        Changed your mind? An organization admin can resubscribe you from the digest settings.
      {:else if status === 'error'}
        If you keep receiving digests, ask an organization admin to remove your address.
      {/if}
    </CardContent>
  </Card>
</div>
