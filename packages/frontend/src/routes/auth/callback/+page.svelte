<script lang="ts">
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { onMount } from 'svelte';
  import { authStore } from '$lib/stores/auth';
  import { organizationStore } from '$lib/stores/organization';
  import { toastStore } from '$lib/stores/toast';
  import { authAPI } from '$lib/api/auth';
  import { OrganizationsAPI } from '$lib/api/organizations';
  import Spinner from '$lib/components/Spinner.svelte';
  import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '$lib/components/ui/card';
  import { Alert, AlertDescription } from '$lib/components/ui/alert';
  import Button from '$lib/components/ui/button/button.svelte';
  import { smallLogoPath } from '$lib/utils/theme';
  import { takePostAuthRedirect, takeSignInStart } from '$lib/utils/redirect';

  let loading = $state(true);
  let error = $state<string | null>(null);
  let status = $state('Processing authentication...');
  /** Set when the sign-in was not started in this tab: it waits for a yes. */
  let confirm = $state<{ email: string; proceed: () => void } | null>(null);

  onMount(async () => {
    try {
      // Get token from URL params (set by backend callback redirect)
      const token = page.url.searchParams.get('token');
      const expires = page.url.searchParams.get('expires');
      const isNewUser = page.url.searchParams.get('new_user') === 'true';
      const startedHere = takeSignInStart(page.url.searchParams.get('state'));

      // Scrub the token (and other sensitive params) from the URL/history
      // immediately so it never leaks into browser history, the referrer, or
      // any pageview logging that captures window.location.href.
      if (typeof history !== 'undefined') {
        history.replaceState(null, '', '/auth/callback');
      }

      if (!token) {
        error = 'No authentication token received. Please try logging in again.';
        loading = false;
        return;
      }

      status = 'Validating session...';

      // Validate the token and get user info
      const { user } = await authAPI.getMe(token);

      // Signed in at once only for what this tab asked for; otherwise the
      // account is shown and accepted first.
      if (!startedHere) {
        loading = false;
        await new Promise<void>((proceed) => (confirm = { email: user.email, proceed }));
        confirm = null;
        loading = true;
      }

      // Store auth state
      authStore.setAuth(user, token);

      status = 'Loading organizations...';

      // Fetch user's organizations
      const organizationsAPI = new OrganizationsAPI(() => token);
      const orgs = await organizationStore.fetchOrganizations(async () => {
        const response = await organizationsAPI.getOrganizations();
        return response.organizations;
      });

      if (isNewUser) {
        toastStore.success('Account created');
      } else {
        toastStore.success('Welcome back');
      }

      // Back to where the sign-in started (e.g. an invitation, so the invitee
      // joins that organization instead of creating one), else by organization status.
      const next = takePostAuthRedirect();
      if (next) {
        goto(next);
      } else if (orgs.length === 0) {
        goto('/onboarding');
      } else {
        goto('/dashboard');
      }
    } catch (e) {
      console.error('Auth callback error:', e);
      error = e instanceof Error ? e.message : 'Authentication failed. Please try again.';
      loading = false;
    }
  });
</script>

<svelte:head>
  <title>Authenticating - LogTide</title>
</svelte:head>

<div class="min-h-screen flex items-center justify-center bg-background p-4">
  <Card class="w-full max-w-md">
    <CardHeader class="flex flex-row justify-center items-center gap-4">
      <img src={$smallLogoPath} alt="LogTide Logo" class="h-16 w-auto" />
      <div>
        <CardTitle class="text-2xl">
          {#if loading}
            Signing in...
          {:else if error}
            Authentication failed
          {:else if confirm}
            Confirm sign-in
          {:else}
            Welcome!
          {/if}
        </CardTitle>
        <CardDescription>
          {#if loading}
            {status}
          {:else if error}
            There was a problem signing you in
          {/if}
        </CardDescription>
      </div>
    </CardHeader>

    <CardContent class="flex flex-col items-center gap-4">
      {#if confirm}
        <p class="text-sm text-center">
          This sign-in was not started in this tab. Continue only if this is your account:
          <strong class="block break-all">{confirm.email}</strong>
        </p>
        <Button class="w-full" onclick={confirm.proceed}>Continue</Button>
        <Button href="/login" variant="outline" class="w-full">Cancel</Button>
      {:else if loading}
        <Spinner size="lg" />
        <p class="text-sm text-muted-foreground">{status}</p>
      {:else if error}
        <Alert variant="destructive" class="w-full">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
        <Button href="/login" class="w-full">
          Back to login
        </Button>
      {/if}
    </CardContent>
  </Card>
</div>
