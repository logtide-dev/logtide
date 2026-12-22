<script lang="ts">
  import { onMount } from 'svelte';
  import Mail from '@lucide/svelte/icons/mail';
  import { adminAPI, type EmailStatus } from '$lib/api/admin';
  import { toastStore } from '$lib/stores/toast';
  import { Button } from '$lib/components/ui/button';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import SystemHealthCard from './SystemHealthCard.svelte';

  let status = $state<EmailStatus | null>(null);
  let loading = $state(true);
  let error = $state<string | null>(null);
  let sending = $state(false);
  let testError = $state<string | null>(null);

  export async function load() {
    try {
      status = await adminAPI.getEmailStatus();
      error = null;
    } catch (e) {
      error = e instanceof Error && e.message ? e.message : 'Request failed';
    } finally {
      loading = false;
    }
  }

  onMount(() => void load());

  // The later of the two tells how the last send went.
  const verdict = $derived.by(() => {
    if (!status) return null;
    const { lastSuccessAt: ok, lastFailureAt: failed } = status;
    if (failed && (!ok || failed > ok)) return { text: 'Last send failed', tone: 'text-destructive-text' };
    if (ok) return { text: 'Last send worked', tone: 'text-success-text' };
    return { text: 'No email sent yet', tone: 'text-muted-foreground' };
  });

  async function sendTest() {
    sending = true;
    testError = null;
    try {
      const { to } = await adminAPI.sendTestEmail();
      toastStore.success(`Test email sent to ${to}`);
    } catch (e) {
      testError = e instanceof Error ? e.message : 'Request failed';
    } finally {
      sending = false;
      await load();
    }
  }
</script>

<SystemHealthCard title="Email (SMTP)" icon={Mail} {loading} {error} hasData={!!status} onRetry={load}>
  {#if status && !status.configured}
    <p class="text-sm text-muted-foreground">
      SMTP is not configured: invitations, password resets, email verification, digests and email notifications
      are not sent. Set SMTP_HOST and the related environment variables, then restart.
    </p>
  {:else if status}
    <div class="space-y-3 text-sm">
      <p class="font-medium {verdict?.tone}">{verdict?.text}</p>
      <dl class="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1">
        <dt class="text-muted-foreground">Server</dt>
        <dd class="break-all">{status.host}:{status.port}</dd>
        <dt class="text-muted-foreground">Sender</dt>
        <dd class="break-all">{status.from}</dd>
        <dt class="text-muted-foreground">Last success</dt>
        <dd>{#if status.lastSuccessAt}<Timestamp value={status.lastSuccessAt} />{:else}None recorded{/if}</dd>
        <dt class="text-muted-foreground">Last failure</dt>
        <dd>{#if status.lastFailureAt}<Timestamp value={status.lastFailureAt} />{:else}None recorded{/if}</dd>
        {#if status.lastError}
          <dt class="text-muted-foreground">Last error</dt>
          <dd class="break-words font-mono text-xs">{status.lastError}</dd>
        {/if}
      </dl>
      <div class="space-y-2">
        <Button variant="outline" size="sm" disabled={sending} onclick={sendTest}>Send test email</Button>
        <p class="text-xs text-muted-foreground">
          The test goes to your own address. A sent message can still be filtered before it reaches the inbox.
        </p>
        {#if testError}
          <p role="alert" class="break-words text-destructive-text">The test failed: {testError}</p>
        {/if}
      </div>
    </div>
  {/if}
</SystemHealthCard>
