<script lang="ts">
  import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '$lib/components/ui/dialog';
  import { SelectField } from '$lib/components/ui/select';
  import Button from '$lib/components/ui/button/button.svelte';
  import Input from '$lib/components/ui/input/input.svelte';
  import Label from '$lib/components/ui/label/label.svelte';
    import Spinner from './Spinner.svelte';
  import UserPlus from '@lucide/svelte/icons/user-plus';
  import Mail from '@lucide/svelte/icons/mail';
  import type { OrgRole } from '@logtide/shared';

  interface Props {
    onSubmit: (data: { email: string; role: OrgRole }) => Promise<{ type: 'notification_sent' | 'email_sent'; message: string }>;
    open?: boolean;
    /** Role of the person inviting. Only owners can invite admins (same rule as promoting). */
    inviterRole?: OrgRole | null;
  }

  let { onSubmit, open = $bindable(false), inviterRole = null }: Props = $props();
  let email = $state('');
  let role = $state<string>('member');
  const roleOptions = $derived([
    { value: 'member', label: 'Member' },
    ...(inviterRole === 'owner' ? [{ value: 'admin', label: 'Admin' }] : []),
  ]);
  let submitting = $state(false);
  let error = $state('');
  let successMessage = $state('');

  async function handleSubmit(e: Event) {
    e.preventDefault();
    error = '';
    successMessage = '';

    submitting = true;
    try {
      const result = await onSubmit({
        email: email.trim().toLowerCase(),
        role: role as OrgRole,
      });

      successMessage = result.message;

      // Reset form after short delay to show success
      setTimeout(() => {
        email = '';
        role = 'member';
        successMessage = '';
        open = false;
      }, 2000);
    } catch (e) {
      error = e instanceof Error ? e.message : 'Failed to invite member';
    } finally {
      submitting = false;
    }
  }

  $effect(() => {
    if (!open) {
      error = '';
      successMessage = '';
    }
  });

</script>

<Dialog bind:open>
  <DialogContent class="sm:max-w-[500px]">
    <DialogHeader>
      <DialogTitle class="flex items-center gap-2">
        <UserPlus class="w-5 h-5" />
        Invite member
      </DialogTitle>
      <DialogDescription>
        Invite someone to join your organization. They'll receive a notification and can accept the invitation when ready.
      </DialogDescription>
    </DialogHeader>

    <form onsubmit={handleSubmit} class="space-y-4 py-4">
      <div class="space-y-2">
        <Label for="member-email">Email address</Label>
        <div class="relative">
          <Mail class="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-muted-foreground" />
          <Input
            id="member-email"
            type="email"
            placeholder="colleague@logtide.dev"
            bind:value={email}
            disabled={submitting || !!successMessage}
            required
            autofocus
            class="pl-10"
          />
        </div>
      </div>

      <div class="space-y-2">
        <Label for="member-role">Role</Label>
        <SelectField
          id="member-role"
          class="w-full"
          bind:value={role}
          options={roleOptions}
          disabled={submitting || !!successMessage}
        />
        <p class="text-xs text-muted-foreground">
          {#if role === 'admin'}
            Admins can invite members, manage roles, and remove members (except the owner).
          {:else}
            Members can view all organization data and work on incidents, errors, saved searches and dashboards. They cannot change projects, API keys, rules, monitors, PII masking, pipelines, notifications or members.
          {/if}
        </p>
      </div>

      {#if error}
        <div class="text-sm text-destructive-text bg-destructive/10 p-3 rounded-md">
          {error}
        </div>
      {/if}

      {#if successMessage}
        <div class="text-sm text-success-text bg-success/10 p-3 rounded-md">
          {successMessage}
        </div>
      {/if}

      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          onclick={() => open = false}
          disabled={submitting}
        >
          Cancel
        </Button>
        <Button
          type="submit"
          disabled={submitting || !email.trim() || !!successMessage}
          class="gap-2"
        >
          {#if submitting}
            <Spinner size="sm" />
            Inviting...
          {:else}
            <UserPlus class="w-4 h-4" />
            Send invitation
          {/if}
        </Button>
      </DialogFooter>
    </form>
  </DialogContent>
</Dialog>
