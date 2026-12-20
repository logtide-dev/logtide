<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { onDestroy, onMount } from 'svelte';
  import { authStore } from '$lib/stores/auth';
  import { toastStore } from '$lib/stores/toast';
  import { UsersAPI, type UpdateUserInput } from '$lib/api/users';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import SettingsSection from '$lib/components/app/SettingsSection.svelte';
  import Save from '@lucide/svelte/icons/save';

  let token = $state<string | null>(null);
  let saving = $state(false);
  let name = $state('');
  let email = $state('');
  let savedName = $state('');
  let savedEmail = $state('');
  let currentPassword = $state('');
  // null until known; false for accounts that sign in with SSO only, whose
  // email belongs to the identity provider and cannot be changed here.
  let hasPassword = $state<boolean | null>(null);

  const emailChanged = $derived(email.trim().toLowerCase() !== savedEmail.trim().toLowerCase());

  const unsubAuthStore = authStore.subscribe((state) => {
    token = state.token;
    if (state.user) {
      name = savedName = state.user.name || '';
      email = savedEmail = state.user.email || '';
    }
  });

  onMount(async () => {
    if (!token) return;
    try {
      hasPassword = (await new UsersAPI(() => token).getAccount()).hasPassword;
    } catch {
      // The backend still decides; the password field shows when needed.
    }
  });

  onDestroy(() => {
    unsubAuthStore();
  });

  async function saveProfile() {
    if (!token) {
      toastStore.error('Not authenticated');
      return;
    }
    // Only what changed: a rename never needs the password.
    const input: UpdateUserInput = {};
    if (name !== savedName) input.name = name;
    if (emailChanged) {
      if (!currentPassword) {
        toastStore.error('Enter your current password to change the email');
        return;
      }
      input.email = email;
      input.currentPassword = currentPassword;
    }
    if (Object.keys(input).length === 0) {
      toastStore.info('Nothing to save');
      return;
    }
    saving = true;
    try {
      const api = new UsersAPI(() => token);
      const response = await api.updateCurrentUser(input);
      currentPassword = '';
      authStore.updateUser(response.user);
      toastStore.success('Profile updated');
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Failed to update profile');
    } finally {
      saving = false;
    }
  }
</script>

<svelte:head>
  <title>Profile - LogTide</title>
</svelte:head>

<div class="space-y-6">
  <PageHeader
    title="Profile"
    appliesTo="you"
    description="Your name and email, shown across the app."
  />

  <SettingsSection title="Profile information" description="Name and email shown across the app">
    <form
      class="space-y-4"
      onsubmit={(e) => {
        e.preventDefault();
        saveProfile();
      }}
    >
      <div class="space-y-2">
        <Label for="name">Name</Label>
        <Input id="name" type="text" placeholder="Your name" bind:value={name} disabled={saving} required />
      </div>
      <div class="space-y-2">
        <Label for="email">Email</Label>
        <Input
          id="email"
          type="email"
          placeholder="your@email.com"
          bind:value={email}
          disabled={saving || hasPassword === false}
          required
        />
        {#if hasPassword === false}
          <p class="text-sm text-muted-foreground">
            You sign in with single sign-on: your email comes from your identity provider.
          </p>
        {/if}
      </div>
      {#if emailChanged && hasPassword !== false}
        <div class="space-y-2">
          <Label for="profile-current-password">Current password</Label>
          <Input
            id="profile-current-password"
            type="password"
            placeholder="Needed to change the email"
            bind:value={currentPassword}
            disabled={saving}
            autocomplete="current-password"
            required
          />
        </div>
      {/if}
      <Button {@attach shortcutKey(PAGE_KEYS.save, 'Save')} type="submit" disabled={saving} class="gap-2">
        <Save class="w-4 h-4" aria-hidden="true" />
        {saving ? 'Saving...' : 'Save changes'}
      </Button>
    </form>
  </SettingsSection>
</div>
