<script lang="ts">
  import { onMount } from 'svelte';
  import { authStore } from '$lib/stores/auth';
  import { authAPI } from '$lib/api/auth';
  import { shouldShowVerifyBanner } from '$lib/utils/email-verification';
  import Button from '$lib/components/ui/button/button.svelte';
  import MailWarning from '@lucide/svelte/icons/mail-warning';
  import Notice from '$lib/components/app/Notice.svelte';

  let visible = $state(false);
  let sending = $state(false);
  let message = $state<string | null>(null);
  let failed = $state(false);

  onMount(async () => {
    const token = $authStore.token;
    if (!token) return;
    try {
      const config = await authAPI.getAuthConfig();
      if (config.emailVerificationRequired !== true) return;
      const { user } = await authAPI.getMe(token);
      visible = shouldShowVerifyBanner(config.emailVerificationRequired, user?.emailVerified);
    } catch {
      visible = false;
    }
  });

  async function resend() {
    sending = true;
    message = null;
    failed = false;
    try {
      await authAPI.resendVerification($authStore.token);
      message = 'Verification email sent. Check your inbox.';
    } catch (e) {
      failed = true;
      message = e instanceof Error ? e.message : 'Could not send the verification email';
    } finally {
      sending = false;
    }
  }
</script>

{#if visible}
  <Notice
    bar
    tone="warning"
    icon={MailWarning}
    title="Verify your email"
    text="Confirm your address to create projects and API keys. We sent you a link."
  >
    {#if message}<p class={failed ? 'text-destructive-text' : 'font-medium'}>{message}</p>{/if}
    {#snippet actions()}
      <Button variant="outline" size="sm" class="h-8 max-md:h-11" disabled={sending} onclick={resend}>
        {sending ? 'Sending...' : 'Resend email'}
      </Button>
    {/snippet}
  </Notice>
{/if}
