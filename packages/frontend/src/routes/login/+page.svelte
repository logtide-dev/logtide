<script lang="ts">
  import { onMount, onDestroy, untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { get } from 'svelte/store';
  import { authStore } from '$lib/stores/auth';
  import { organizationStore } from '$lib/stores/organization';
  import { toastStore } from '$lib/stores/toast';
  import { authAPI, type AuthProvider, type AuthResponse } from '$lib/api/auth';
  import { OrganizationsAPI } from '$lib/api/organizations';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '$lib/components/ui/card';
  import { Alert, AlertDescription } from '$lib/components/ui/alert';
  import Spinner from '$lib/components/Spinner.svelte';
  import Footer from '$lib/components/Footer.svelte';
  import ProviderSelector from '$lib/components/auth/ProviderSelector.svelte';
  import LdapLoginForm from '$lib/components/auth/LdapLoginForm.svelte';
  import { extensionLoginDiscovery, safeExternalUrl } from '$lib/extensions/registry';
  import { logoPath } from '$lib/utils/theme';
  import { isSafeInternalPath, rememberPostAuthRedirect, rememberSignInStart, safeRedirect } from '$lib/utils/redirect';

  // Get redirect URL and error from query params
  let redirectUrl = $derived(page.url.searchParams.get('redirect'));
  // Sanitize the reflected error param to limit content-spoofing on this trusted
  // page: strip control characters and cap the length while preserving the short
  // provider error descriptions the backend legitimately forwards here.
  function sanitizeErrorParam(value: string | null): string {
    if (!value) return '';
    // eslint-disable-next-line no-control-regex
    const cleaned = value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
    return cleaned.length > 200 ? `${cleaned.slice(0, 200)}...` : cleaned;
  }
  let urlError = $derived(sanitizeErrorParam(page.url.searchParams.get('error')));

  // Login mode: 'select' (provider selection), 'local' (email/password), 'ldap' (LDAP form)
  type LoginMode = 'select' | 'local' | 'ldap';
  let mode = $state<LoginMode>('select');
  let selectedLdapProvider = $state<AuthProvider | null>(null);

  let email = $state('');
  let password = $state('');
  // svelte-ignore state_referenced_locally
  let error = $state(urlError || '');
  let loading = $state(false);
  let emailError = $state('');
  let passwordError = $state('');
  let token = $state<string | null>(null);
  let hasLocalProvider = $state(true); // Default to true for initial load
  let organizationsAPI = $derived(new OrganizationsAPI(() => token));
  let checkingAuthMode = $state(true);
  let passwordResetEnabled = $state(false);
  let hasExternalProvider = $state(false);

  // Two step login, only when an extension handles discovery. Without one the
  // form shows email and password together, as always.
  let discover = $state<((email: string) => Promise<{ redirectUrl: string } | null>) | null>(null);
  let showPassword = $state(true);
  let ssoUrl = $state<string | null>(null);

  // A single sign-on prompt belongs to the email it was computed for.
  $effect(() => {
    void email;
    untrack(() => {
      ssoUrl = null;
    });
  });

  // Check auth mode on mount - redirect if auth-free mode
  onMount(async () => {
    // Already signed in (e.g. the website's "Sign in" link): go to the app
    // instead of showing the form, which reads as being logged out.
    if (get(authStore).token) {
      goto(safeRedirect(redirectUrl), { replaceState: true });
      return;
    }
    try {
      const config = await authAPI.getAuthConfig();
      if (config.authMode === 'none') {
        // Auth-free mode: redirect to dashboard directly (validate the
        // user-supplied redirect to prevent open redirect)
        goto(safeRedirect(redirectUrl));
        return;
      }
      passwordResetEnabled = config.passwordResetEnabled === true;
      discover = extensionLoginDiscovery(config);
      showPassword = discover === null;
    } catch (e) {
      console.error('Failed to get auth config:', e);
    }
    try {
      const { providers } = await authAPI.getProviders();
      hasExternalProvider = providers.some((p) => p.type !== 'local');
    } catch {
      // The provider selector reports its own load failure.
    }
    checkingAuthMode = false;
  });

  const unsubAuthStore = authStore.subscribe((state) => {
    token = state.token;
  });

  onDestroy(() => {
    unsubAuthStore();
  });

  function validateEmail(): boolean {
    emailError = '';
    if (!email) {
      emailError = 'Email is required';
      return false;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      emailError = 'Please enter a valid email';
      return false;
    }
    return true;
  }

  function validateForm(): boolean {
    passwordError = '';
    let isValid = validateEmail();

    if (!password) {
      passwordError = 'Password is required';
      isValid = false;
    }

    return isValid;
  }

  async function handleContinue() {
    if (!discover) return;
    if (!validateEmail()) {
      error = 'Please fix the errors below';
      return;
    }

    loading = true;
    error = '';
    try {
      const result = await discover(email);
      const url = result ? safeExternalUrl(result.redirectUrl) : null;
      if (url) {
        ssoUrl = url;
      } else if (hasLocalProvider) {
        showPassword = true;
      } else {
        error = 'No single sign-on is set up for this email address.';
      }
    } catch {
      if (hasLocalProvider) showPassword = true;
      else error = 'Could not check this email address. Try again.';
    } finally {
      loading = false;
    }
  }

  function handleUseDifferentEmail() {
    showPassword = false;
    ssoUrl = null;
    password = '';
    passwordError = '';
    error = '';
  }

  function handleShowPassword() {
    ssoUrl = null;
    showPassword = true;
  }

  function handleSsoContinue() {
    if (!ssoUrl) return;
    rememberPostAuthRedirect(redirectUrl);
    window.location.assign(ssoUrl);
  }

  async function handleLocalSubmit() {
    if (!showPassword) {
      await handleContinue();
      return;
    }
    ssoUrl = null;
    if (!validateForm()) {
      error = 'Please fix the errors below';
      return;
    }

    loading = true;
    error = '';

    try {
      const response = await authAPI.login({ email, password });
      await handleLoginSuccess(response);
    } catch (e) {
      const errorMsg = e instanceof Error ? e.message : 'Login failed';
      error = errorMsg;
      toastStore.error(errorMsg);
      if ((e as { code?: string } | null)?.code === 'sso_required') {
        const url = safeExternalUrl((e as { redirectUrl?: unknown }).redirectUrl);
        if (url) ssoUrl = url;
      }
    } finally {
      loading = false;
    }
  }

  async function handleLoginSuccess(response: AuthResponse & { isNewUser?: boolean }) {
    authStore.setAuth(response.user, response.session.token);

    // Fetch user's organizations
    const orgs = await organizationStore.fetchOrganizations(async () => {
      const orgResponse = await organizationsAPI.getOrganizations();
      return orgResponse.organizations;
    });

    if (response.isNewUser) {
      toastStore.success('Account created');
    } else {
      toastStore.success('Welcome back');
    }

    // If there's a redirect URL (e.g., invitation), go there
    // Validate to prevent open redirect (see isSafeInternalPath)
    if (isSafeInternalPath(redirectUrl)) {
      goto(redirectUrl);
    } else if (orgs.length === 0) {
      // No organizations -> redirect to onboarding tutorial
      goto('/onboarding');
    } else {
      // Has organizations (auto-selected by fetchOrganizations) -> redirect to dashboard
      goto('/dashboard');
    }
  }

  function handleSelectLocal() {
    mode = 'local';
    error = '';
  }

  async function handleSelectOidc(provider: AuthProvider) {
    loading = true;
    error = '';

    try {
      const { url, state } = await authAPI.getOidcAuthorizationUrl(provider.slug);
      // Redirect to OIDC provider; /auth/callback picks the destination
      // (e.g. an invitation) back up.
      rememberPostAuthRedirect(redirectUrl);
      rememberSignInStart(state);
      window.location.href = url;
    } catch (e) {
      const errorMsg = e instanceof Error ? e.message : 'Failed to start SSO login';
      error = errorMsg;
      toastStore.error(errorMsg);
      loading = false;
    }
  }

  function handleSelectLdap(provider: AuthProvider) {
    selectedLdapProvider = provider;
    mode = 'ldap';
    error = '';
  }

  function handleLdapSuccess(response: AuthResponse & { isNewUser: boolean }) {
    handleLoginSuccess(response);
  }

  function handleLdapSsoRequired(url: string | null) {
    ssoUrl = safeExternalUrl(url);
  }

  function handleBack() {
    ssoUrl = null;
    mode = 'select';
    selectedLdapProvider = null;
    error = '';
  }

  function handleProvidersLoaded(hasLocal: boolean) {
    hasLocalProvider = hasLocal;
  }
</script>

<svelte:head>
  <title>Sign in - LogTide</title>
</svelte:head>

<div class="min-h-screen flex flex-col bg-background">
  <div class="flex-1 flex items-center justify-center p-4">
    {#if checkingAuthMode}
      <Card class="w-full max-w-md">
        <CardContent class="flex flex-col items-center justify-center py-12">
          <Spinner size="lg" />
          <p class="text-muted-foreground mt-4">Checking authentication...</p>
        </CardContent>
      </Card>
    {:else}
    <Card class="w-full max-w-md">
      <CardHeader class="flex flex-col justify-center items-center gap-3 text-center">
        <img src={$logoPath} alt="LogTide Logo" class="h-12 w-auto" />
        <div>
          <CardTitle class="text-2xl">Welcome back</CardTitle>
          <CardDescription>Sign in to your LogTide account</CardDescription>
        </div>
      </CardHeader>

      <CardContent class="space-y-4">
        {#if error}
          <Alert variant="destructive">
            <AlertDescription>{error}</AlertDescription>
          </Alert>
        {/if}

        {#if mode === 'select'}
          <!-- Provider Selection -->
          <ProviderSelector
            onSelectLocal={handleSelectLocal}
            onSelectOidc={handleSelectOidc}
            onSelectLdap={handleSelectLdap}
            onProvidersLoaded={handleProvidersLoaded}
          />

          <!-- Local login form shown after provider selector when local is available -->
          <!-- With password sign-in off the form stays only as the email step of an extension's SSO lookup -->
          {#if hasLocalProvider || discover !== null}
          <form onsubmit={(e: SubmitEvent) => { e.preventDefault(); handleLocalSubmit(); }}>
            <div class="space-y-4">
              <div class="space-y-2">
                <Label for="email">Email</Label>
                <Input
                  id="email"
                  type="email"
                  placeholder="you@example.com"
                  bind:value={email}
                  disabled={loading}
                  readonly={discover !== null && (showPassword || ssoUrl !== null)}
                  required
                  class={emailError ? 'border-destructive' : ''}
                />
                {#if emailError}
                  <p class="text-sm text-destructive-text">{emailError}</p>
                {/if}
                {#if discover !== null && (showPassword || ssoUrl !== null)}
                  <button type="button" class="text-sm text-primary-text hover:underline" onclick={handleUseDifferentEmail}>Use a different email</button>
                {/if}
              </div>

              {#if ssoUrl}
                <Button type="button" class="w-full" onclick={handleSsoContinue}>Continue with single sign-on</Button>
                {#if !showPassword && hasLocalProvider}
                  <button type="button" class="block w-full text-center text-sm text-primary-text hover:underline" onclick={handleShowPassword}>Sign in with a password instead</button>
                {/if}
              {/if}

              {#if showPassword}
              <div class="space-y-2">
                <div class="flex items-center justify-between">
                  <Label for="password">Password</Label>
                  {#if passwordResetEnabled}
                    <a href="/forgot-password" class="text-sm text-primary-text hover:underline">Forgot password?</a>
                  {/if}
                </div>
                <Input
                  id="password"
                  type="password"
                  placeholder="••••••••"
                  bind:value={password}
                  disabled={loading}
                  required
                  class={passwordError ? 'border-destructive' : ''}
                />
                {#if passwordError}
                  <p class="text-sm text-destructive-text">{passwordError}</p>
                {/if}
              </div>

              <Button type="submit" class="w-full gap-2" disabled={loading}>
                {#if loading}
                  <Spinner size="sm" />
                  Signing in...
                {:else}
                  {hasExternalProvider ? 'Sign in with email' : 'Sign in'}
                {/if}
              </Button>
              {:else if !ssoUrl}
              <Button type="submit" class="w-full gap-2" disabled={loading}>
                {#if loading}
                  <Spinner size="sm" />
                  Checking...
                {:else}
                  Continue
                {/if}
              </Button>
              {/if}
            </div>
          </form>
          {/if}

        {:else if mode === 'ldap' && selectedLdapProvider}
          <!-- LDAP Login Form -->
          <LdapLoginForm
            provider={selectedLdapProvider}
            onSuccess={handleLdapSuccess}
            onBack={handleBack}
            onSsoRequired={handleLdapSsoRequired}
          />
          {#if ssoUrl}
            <Button type="button" class="w-full" onclick={handleSsoContinue}>Continue with single sign-on</Button>
          {/if}
        {/if}
      </CardContent>

      <CardFooter class="flex flex-col gap-4">
        <p class="text-sm text-muted-foreground text-center">
          Don't have an account?
          <a href="/register{redirectUrl ? `?redirect=${encodeURIComponent(redirectUrl)}` : ''}" class="text-primary-text hover:underline">Sign up</a>
        </p>
      </CardFooter>
    </Card>
    {/if}
  </div>

  <Footer />
</div>
