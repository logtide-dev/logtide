<script lang="ts">
  import { onMount } from 'svelte';
  import { page } from '$app/state';
  import { authStore } from '$lib/stores/auth';
  import { authAPI } from '$lib/api/auth';
  import { OnboardingAPI } from '$lib/api/onboarding';
  import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '$lib/components/ui/card';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import MailCheck from '@lucide/svelte/icons/mail-check';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import CircleAlert from '@lucide/svelte/icons/circle-alert';

  // The link only opens this page: the token is spent by the button, so a
  // mail scanner or link preview fetching the url cannot use it up.
  let status = $state<'ready' | 'working' | 'done' | 'error'>('ready');
  let errorMessage = $state('');
  let linkToken = $state<string | null>(null);
  let signedIn = $derived(!!$authStore.token);
  // Where the primary action goes once the address is verified. Signed-in
  // users with unfinished onboarding resume it instead of landing on the dashboard.
  let continueSetup = $state(false);
  let resendEmail = $state('');
  let resending = $state(false);
  let resent = $state(false);
  let resendError = $state('');

  onMount(() => {
    linkToken = page.url.searchParams.get('token');
    if (!linkToken) {
      status = 'error';
      errorMessage = 'This verification link is missing its token.';
    }
  });

  async function verify() {
    if (!linkToken || status === 'working') return;
    status = 'working';
    try {
      const sessionToken = $authStore.token;
      await authAPI.verifyEmail(linkToken, sessionToken);
      if (sessionToken) {
        try {
          const onboarding = await new OnboardingAPI(() => sessionToken).getState();
          continueSetup = !onboarding.tutorialCompleted && !onboarding.tutorialSkipped;
        } catch {
          // Falling back to the dashboard is always safe.
        }
      }
      status = 'done';
    } catch (e) {
      status = 'error';
      errorMessage = e instanceof Error ? e.message : 'This verification link is invalid or expired.';
    }
  }

  async function resend() {
    if (resending) return;
    resending = true;
    resendError = '';
    try {
      await authAPI.resendVerification($authStore.token, resendEmail.trim() || undefined);
      resent = true;
    } catch (e) {
      resendError = e instanceof Error ? e.message : 'Could not send the verification email';
    } finally {
      resending = false;
    }
  }
</script>

<svelte:head>
  <title>Verify email - LogTide</title>
</svelte:head>

<div class="flex min-h-screen items-center justify-center bg-background px-4">
  <Card class="w-full max-w-md">
    <CardHeader class="text-center">
      <div class="mx-auto mb-2 flex h-12 w-12 items-center justify-center rounded-full bg-muted">
        {#if status === 'ready' || status === 'working'}
          <MailCheck class="h-6 w-6 text-muted-foreground" />
        {:else if status === 'done'}
          <CircleCheck class="h-6 w-6 text-success-text" />
        {:else}
          <CircleAlert class="h-6 w-6 text-destructive-text" />
        {/if}
      </div>
      <CardTitle>
        {#if status === 'ready'}
          Verify your email
        {:else if status === 'working'}
          Verifying your email...
        {:else if status === 'done'}
          Email verified
        {:else}
          Verification failed
        {/if}
      </CardTitle>
      <CardDescription>
        {#if status === 'ready'}
          Confirm that this address belongs to you.
        {:else if status === 'working'}
          One moment while we confirm your address.
        {:else if status === 'done'}
          Thanks, your email address is confirmed. You can now create projects and API keys.
        {:else}
          {errorMessage}
        {/if}
      </CardDescription>
    </CardHeader>
    <CardContent class="flex flex-col items-center gap-2 text-center text-sm text-muted-foreground">
      {#if status === 'ready' || status === 'working'}
        <Button onclick={verify} disabled={status === 'working'}>
          {status === 'working' ? 'Verifying...' : 'Verify email'}
        </Button>
      {:else if status === 'done'}
        <Button href={!signedIn ? '/login' : continueSetup ? '/onboarding' : '/dashboard'}>
          {!signedIn ? 'Sign in' : continueSetup ? 'Continue setup' : 'Go to dashboard'}
        </Button>
      {:else if status === 'error'}
        {#if resent}
          <p>If the account exists and is not verified yet, a new verification email is on its way.</p>
        {:else}
          <form
            class="flex w-full flex-col gap-2"
            onsubmit={(e) => {
              e.preventDefault();
              resend();
            }}
          >
            {#if !signedIn}
              <Input
                type="email"
                placeholder="your@email.com"
                aria-label="Your email address"
                bind:value={resendEmail}
                required
                disabled={resending}
              />
            {/if}
            <Button type="submit" disabled={resending}>
              {resending ? 'Sending...' : 'Send a new link'}
            </Button>
            {#if resendError}
              <p class="text-destructive-text">{resendError}</p>
            {/if}
          </form>
        {/if}
        <Button variant="outline" href={signedIn ? '/dashboard' : '/login'}>
          {signedIn ? 'Go to dashboard' : 'Sign in'}
        </Button>
      {/if}
    </CardContent>
  </Card>
</div>
