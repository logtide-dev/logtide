<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { onDestroy, onMount } from 'svelte';
  import { goto } from '$app/navigation';
  import { authStore } from '$lib/stores/auth';
  import { toastStore } from '$lib/stores/toast';
  import { UsersAPI, type AccountInfo } from '$lib/api/users';
  import { organizationStore } from '$lib/stores/organization';
  import { authAPI } from '$lib/api/auth';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import SettingsSection from '$lib/components/app/SettingsSection.svelte';
  import DangerZone from '$lib/components/app/DangerZone.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import PasswordStrengthField from '$lib/components/auth/PasswordStrengthField.svelte';
  import { isStrongPassword } from '$lib/utils/password-check';
  import Save from '@lucide/svelte/icons/save';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import Notice from '$lib/components/app/Notice.svelte';

  let token = $state<string | null>(null);
  let userEmail = $state('');
  let saving = $state(false);
  let showDeleteDialog = $state(false);

  let currentPassword = $state('');
  let newPassword = $state('');
  let newPasswordOk = $state(false);
  let userName = $state('');
  let confirmPassword = $state('');
  let deletePassword = $state('');
  // What the user typed in the dialog: an SSO-only account sends it as its confirmation.
  let deleteConfirmText = $state('');
  // An SSO-only account must have signed in within the last 15 minutes to delete itself.
  let reauthRequired = $state(false);
  const SECURITY_PATH = '/dashboard/settings/account/security';
  // Off when an admin disabled email and password sign-in for the instance.
  let passwordSignIn = $state(true);
  // Whether the account has a password and which organizations it owns. Until
  // loaded (or when it fails) the delete stays off: it cannot say what goes.
  let account = $state<AccountInfo | null>(null);
  let accountError = $state(false);
  const blockingOrgs = $derived(account?.ownedOrganizations.filter((o) => o.otherMemberCount > 0) ?? []);
  const deletedOrgs = $derived(account?.ownedOrganizations.filter((o) => o.otherMemberCount === 0) ?? []);
  const canStartDelete = $derived(account !== null && blockingOrgs.length === 0);

  function memberLabel(n: number): string {
    return `${n.toLocaleString('en-US')} ${n === 1 ? 'member' : 'members'}`;
  }

  async function loadAccount() {
    if (!token) return;
    try {
      account = await new UsersAPI(() => token).getAccount();
      accountError = false;
    } catch {
      accountError = true;
    }
  }

  onMount(async () => {
    void loadAccount();
    try {
      const { providers } = await authAPI.getProviders();
      passwordSignIn = providers.some((p) => p.type === 'local');
    } catch {
      // Keep the form: the backend still decides.
    }
  });

  // Signs out and comes back here after a fresh sign-in.
  async function signInAgain() {
    if (token) {
      try {
        await authAPI.logout(token);
      } catch (e) {
        console.error('Logout request failed', e);
      }
    }
    authStore.clearAuth();
    goto(`/login?redirect=${encodeURIComponent(SECURITY_PATH)}`);
  }

  // Ownership is transferred from the members page of that organization.
  function transferOwnership(orgId: string) {
    organizationStore.setCurrentOrganization(orgId);
    goto('/dashboard/settings/members');
  }

  const unsubAuthStore = authStore.subscribe((state) => {
    token = state.token;
    userEmail = state.user?.email || '';
    userName = state.user?.name || '';
  });

  onDestroy(() => {
    unsubAuthStore();
  });

  async function changePassword() {
    if (!token) {
      toastStore.error('Not authenticated');
      return;
    }
    if (!currentPassword) {
      toastStore.error('Current password is required');
      return;
    }
    if (!newPassword) {
      toastStore.error('New password is required');
      return;
    }
    if (newPassword !== confirmPassword) {
      toastStore.error('Passwords do not match');
      return;
    }
    if (!newPasswordOk) {
      newPasswordOk = await isStrongPassword(newPassword, { email: userEmail, name: userName });
    }
    if (!newPasswordOk) {
      toastStore.error('Choose a stronger password');
      return;
    }

    saving = true;
    try {
      const api = new UsersAPI(() => token);
      await api.updateCurrentUser({ currentPassword, newPassword });
      toastStore.success('Password changed');
      currentPassword = '';
      newPassword = '';
      confirmPassword = '';
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Failed to change password');
    } finally {
      saving = false;
    }
  }

  async function deleteAccount() {
    if (!token) {
      toastStore.error('Not authenticated');
      throw new Error('Not authenticated');
    }
    try {
      const api = new UsersAPI(() => token);
      // An account without a password (SSO only) sends the email as typed.
      await api.deleteCurrentUser(
        account?.hasPassword === false ? { confirmEmail: deleteConfirmText.trim() } : { password: deletePassword }
      );
    } catch (e) {
      if ((e as { code?: string }).code === 'RECENT_SIGN_IN_REQUIRED') {
        // Closes the dialog: the page says to sign in again.
        reauthRequired = true;
        return;
      }
      toastStore.error(e instanceof Error ? e.message : 'Failed to delete account');
      // An organization may have gained a member meanwhile: show it.
      void loadAccount();
      throw e;
    }
    toastStore.success('Account deleted');
    deletePassword = '';
    authStore.clearAuth();
    goto('/login');
  }
</script>

<svelte:head>
  <title>Security - LogTide</title>
</svelte:head>

<div class="space-y-6">
  <PageHeader
    title="Security"
    appliesTo="you"
    description="Change your password or delete your account. Changing the password signs out your other sessions."
  />

  {#if !passwordSignIn}
  <SettingsSection title="Password" description="Email and password sign-in is turned off on this instance. You sign in with your identity provider.">
    <p class="text-sm text-muted-foreground">There is no password to change here.</p>
  </SettingsSection>
  {:else if account?.hasPassword === false}
  <SettingsSection title="Password" description="Your account signs in with single sign-on and has no password here.">
    <p class="text-sm text-muted-foreground">There is no password to change here.</p>
  </SettingsSection>
  {:else}
  <SettingsSection title="Change password" description="Use at least 12 characters, and nothing built from your name or email.">
    <form
      class="space-y-4"
      onsubmit={(e) => {
        e.preventDefault();
        changePassword();
      }}
    >
      <div class="space-y-2">
        <Label for="current-password">Current password</Label>
        <Input
          id="current-password"
          type="password"
          placeholder="Enter current password"
          bind:value={currentPassword}
          disabled={saving}
          autocomplete="current-password"
        />
      </div>
      <PasswordStrengthField
        id="new-password"
        label="New password"
        bind:value={newPassword}
        bind:ok={newPasswordOk}
        user={{ email: userEmail, name: userName }}
        disabled={saving}
      />
      <div class="space-y-2">
        <Label for="confirm-password">Confirm new password</Label>
        <Input
          id="confirm-password"
          type="password"
          placeholder="Confirm new password"
          bind:value={confirmPassword}
          disabled={saving}
          autocomplete="new-password"
        />
      </div>
      <Button {@attach shortcutKey(PAGE_KEYS.save, 'Save')} type="submit" disabled={saving} class="gap-2">
        <Save class="w-4 h-4" aria-hidden="true" />
        {saving ? 'Saving...' : 'Change password'}
      </Button>
    </form>
  </SettingsSection>
  {/if}

  <DangerZone>
    <div class="space-y-1">
      <h3 class="font-medium">Delete account</h3>
      <p class="text-sm text-muted-foreground">
        Permanently delete your account and your access to the organizations you belong to.
      </p>
    </div>
    {#if accountError}
      <p class="text-sm text-destructive-text">Could not load your organizations. Reload the page to delete your account.</p>
    {:else if account && account.ownedOrganizations.length > 0}
      <div class="space-y-2 text-sm">
        <p>Organizations you own:</p>
        <ul class="space-y-2">
          {#each account.ownedOrganizations as org (org.id)}
            <li class="flex flex-wrap items-center justify-between gap-2 rounded-md border p-2">
              <span>
                <span class="font-medium">{org.name}</span>
                <span class="text-muted-foreground">({memberLabel(org.memberCount)})</span>
              </span>
              {#if org.otherMemberCount > 0}
                <Button variant="outline" size="sm" onclick={() => transferOwnership(org.id)}>
                  Transfer ownership
                </Button>
              {:else}
                <span class="text-muted-foreground">Deleted with your account</span>
              {/if}
            </li>
          {/each}
        </ul>
        {#if blockingOrgs.length > 0}
          <p class="text-destructive-text">
            Other people still work in {blockingOrgs.map((o) => o.name).join(', ')}. Transfer ownership to one of
            them before deleting your account.
          </p>
        {/if}
      </div>
    {/if}
    {#if reauthRequired}
      <Notice tone="danger" compact text="Sign in again to delete your account. For your safety this needs a sign-in from the last 15 minutes.">
        {#snippet actions()}<Button size="sm" variant="outline" class="h-8 max-md:h-11" onclick={signInAgain}>Sign in again</Button>{/snippet}
      </Notice>
    {/if}
    <Button
      variant="destructive"
      class="gap-2"
      disabled={!canStartDelete}
      onclick={() => {
        deletePassword = '';
        showDeleteDialog = true;
      }}
    >
      <Trash2 class="w-4 h-4" aria-hidden="true" />
      Delete account
    </Button>
  </DangerZone>
</div>

<ConfirmDialog
  bind:open={showDeleteDialog}
  title="Delete account"
  description={deletedOrgs.length > 0
    ? `This permanently deletes your profile and ${deletedOrgs.map((o) => o.name).join(', ')} with their projects and logs. This cannot be undone.`
    : 'This permanently deletes your profile and your access to shared organizations. This cannot be undone.'}
  confirmLabel="Delete account"
  requireText={userEmail}
  bind:typed={deleteConfirmText}
  confirmDisabled={account?.hasPassword !== false && !deletePassword}
  destructive
  onConfirm={deleteAccount}
>
  {#if account?.hasPassword !== false}
    <div class="space-y-2">
      <Label for="delete-password">Your password</Label>
      <Input
        id="delete-password"
        type="password"
        placeholder="Enter your password"
        bind:value={deletePassword}
        autocomplete="current-password"
      />
    </div>
  {/if}
</ConfirmDialog>
