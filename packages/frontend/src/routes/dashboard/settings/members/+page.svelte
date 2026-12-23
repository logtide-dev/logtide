<script lang="ts">
  import { PAGE_KEYS, shortcutKey } from '$lib/utils/page-shortcuts';
  import { onMount, onDestroy } from 'svelte';
  import { goto } from '$app/navigation';
  import { authStore } from '$lib/stores/auth';
  import { organizationStore } from '$lib/stores/organization';
  import { instanceUpgradeEnabled } from '$lib/utils/upgrade-availability';
  import { describeApiError } from '$lib/utils/capability-error';
  import { viewerCanManageOrg } from '$lib/utils/viewer-role';
  import { toastStore } from '$lib/stores/toast';
  import { OrganizationsAPI } from '$lib/api/organizations';
  import { InvitationsAPI } from '$lib/api/invitations';
  import Button from '$lib/components/ui/button/button.svelte';
  import { buttonVariants } from '$lib/components/ui/button';
  import { Badge } from '$lib/components/ui/badge';
  import type { OrganizationWithRole, OrganizationMemberWithUser, PendingInvitation, OrgRole } from '@logtide/shared';
  import { canManageMembers } from '@logtide/shared';
  import { cn } from '$lib/utils.js';
  import ListPanel from '$lib/components/app/ListPanel.svelte';
  import DataTable from '$lib/components/app/DataTable.svelte';
  import type { DataTableColumn } from '$lib/components/app/data-table';
  import type { Snippet } from 'svelte';
  import PageHeader from '$lib/components/app/PageHeader.svelte';
  import ConfirmDialog from '$lib/components/app/ConfirmDialog.svelte';
  import Avatar from '$lib/components/app/Avatar.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import RoleCapabilitiesTable from '$lib/components/settings/RoleCapabilitiesTable.svelte';
  import { roleLabel } from '$lib/components/settings/roles';
  import Users from '@lucide/svelte/icons/users';
  import Crown from '@lucide/svelte/icons/crown';
  import Shield from '@lucide/svelte/icons/shield';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import UserPlus from '@lucide/svelte/icons/user-plus';
  import MoreHorizontal from '@lucide/svelte/icons/more-horizontal';
  import Mail from '@lucide/svelte/icons/mail';
  import Clock from '@lucide/svelte/icons/clock';
  import RefreshCw from '@lucide/svelte/icons/refresh-cw';
  import X from '@lucide/svelte/icons/x';
  import LogOut from '@lucide/svelte/icons/log-out';
  import ArrowRightLeft from '@lucide/svelte/icons/arrow-right-left';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
  } from '$lib/components/ui/dropdown-menu';
  import { Tabs, TabsContent, TabsList, TabsTrigger } from '$lib/components/ui/tabs';
  import EmptyState from '$lib/components/app/EmptyState.svelte';
  import LoadError from '$lib/components/pipelines/LoadError.svelte';
  import InviteMemberDialog from '$lib/components/InviteMemberDialog.svelte';
  import { SkeletonTable } from '$lib/components/ui/skeleton';

  let user: any = null;
  let token: string | null = null;
  let currentOrg = $state<OrganizationWithRole | null>(null);

  let members = $state<OrganizationMemberWithUser[]>([]);
  let pendingInvitations = $state<PendingInvitation[]>([]);
  let loadingMembers = $state(false);
  let loadingInvitations = $state(false);
  let membersError = $state<string | null>(null);
  let invitationsError = $state<string | null>(null);
  let inviteDialogOpen = $state(false);

  let removeOpen = $state(false);
  let memberToRemove = $state<OrganizationMemberWithUser | null>(null);

  let transferOpen = $state(false);
  let memberToTransfer = $state<OrganizationMemberWithUser | null>(null);

  let confirmLeaveOpen = $state(false);
  let lastLoadedOrgId = $state<string | null>(null);

  const unsubAuthStore = authStore.subscribe((state) => {
    user = state.user;
    token = state.token;
  });

  const unsubOrgStore = organizationStore.subscribe((state) => {
    currentOrg = state.currentOrganization;
    if (currentOrg && currentOrg.id !== lastLoadedOrgId) {
      lastLoadedOrgId = currentOrg.id;
      members = [];
      pendingInvitations = [];
      membersError = null;
      invitationsError = null;
      loadMembers();
      loadInvitations();
    }
  });

  onDestroy(() => {
    unsubAuthStore();
    unsubOrgStore();
  });

  onMount(() => {
    if (!token) {
      goto('/login');
      return;
    }
  });

  async function loadMembers() {
    if (!currentOrg || !token) return;

    loadingMembers = true;
    try {
      const api = new OrganizationsAPI(() => token);
      const response = await api.getOrganizationMembers(currentOrg.id);
      members = response.members;
      membersError = null;
    } catch (e) {
      console.error('Failed to load members:', e);
      membersError = e instanceof Error ? e.message : 'Could not load members';
    } finally {
      loadingMembers = false;
    }
  }

  async function loadInvitations() {
    if (!currentOrg || !token) return;
    if (!canManageMembers(currentOrg.role)) return;

    loadingInvitations = true;
    try {
      const api = new InvitationsAPI(() => token);
      const response = await api.getPendingInvitations(currentOrg.id);
      pendingInvitations = response.invitations;
      invitationsError = null;
    } catch (e) {
      console.error('Failed to load invitations:', e);
      invitationsError = e instanceof Error ? e.message : 'Could not load invitations';
    } finally {
      loadingInvitations = false;
    }
  }

  async function handleInvite(data: { email: string; role: OrgRole }) {
    if (!currentOrg || !token) throw new Error('No organization selected');

    const api = new InvitationsAPI(() => token);
    let result;
    try {
      result = await api.inviteUser(currentOrg.id, data);
    } catch (e) {
      throw new Error(describeApiError(e, viewerCanManageOrg(), instanceUpgradeEnabled(), 'Could not send the invitation'));
    }

    await Promise.all([loadMembers(), loadInvitations()]);

    return result;
  }

  async function handleRevokeInvitation(invitationId: string) {
    if (!currentOrg || !token) return;

    try {
      const api = new InvitationsAPI(() => token);
      await api.revokeInvitation(currentOrg.id, invitationId);
      toastStore.success('Invitation revoked');
      await loadInvitations();
    } catch (e) {
      const errorMsg = e instanceof Error ? e.message : 'Failed to revoke invitation';
      toastStore.error(errorMsg);
    }
  }

  async function handleResendInvitation(invitationId: string) {
    if (!currentOrg || !token) return;

    try {
      const api = new InvitationsAPI(() => token);
      await api.resendInvitation(currentOrg.id, invitationId);
      toastStore.success('Invitation email resent');
      await loadInvitations();
    } catch (e) {
      const errorMsg = describeApiError(e, viewerCanManageOrg(), instanceUpgradeEnabled(), 'Failed to resend invitation');
      toastStore.error(errorMsg);
    }
  }

  async function handleUpdateMemberRole(memberId: string, newRole: OrgRole) {
    if (!currentOrg || !token) return;

    try {
      const api = new OrganizationsAPI(() => token);
      await api.updateMemberRole(currentOrg.id, memberId, newRole);
      toastStore.success('Member role updated');
      await loadMembers();
    } catch (e) {
      const errorMsg = e instanceof Error ? e.message : 'Failed to update member role';
      toastStore.error(errorMsg);
    }
  }

  // The ConfirmDialog handlers below toast the error and rethrow so the dialog
  // stays open for a retry.
  async function handleRemoveMember() {
    if (!currentOrg || !token || !memberToRemove) return;
    const target = memberToRemove;

    try {
      const api = new OrganizationsAPI(() => token);
      await api.removeMember(currentOrg.id, target.id);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Failed to remove member');
      throw e;
    }
    toastStore.success(`${target.user.name} removed from the organization`);
    memberToRemove = null;
    await loadMembers();
  }

  async function handleTransferOwnership() {
    if (!currentOrg || !token || !memberToTransfer) return;
    const orgId = currentOrg.id;
    const target = memberToTransfer;

    try {
      const api = new OrganizationsAPI(() => token);
      await api.transferOwnership(orgId, target.userId);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Failed to transfer ownership');
      throw e;
    }

    toastStore.success(`Ownership transferred to ${target.user.name}`);
    memberToTransfer = null;

    // The transfer already happened; a failed refresh must not look like a failed transfer.
    try {
      const api = new OrganizationsAPI(() => token);
      const { organizations } = await api.getOrganizations();
      organizationStore.setOrganizations(organizations);
      const fresh = organizations.find((o) => o.id === orgId);
      if (fresh) organizationStore.setCurrentOrganization(fresh);
    } catch (e) {
      console.error('Failed to refresh organizations:', e);
    }
    await loadMembers();
  }

  async function handleLeaveOrganization() {
    if (!currentOrg || !token) return;
    const orgId = currentOrg.id;

    try {
      const api = new OrganizationsAPI(() => token);
      await api.leaveOrganization(orgId);
    } catch (e) {
      toastStore.error(e instanceof Error ? e.message : 'Failed to leave organization');
      throw e;
    }

    organizationStore.removeOrganization(orgId);
    toastStore.success('You left the organization');
    goto('/dashboard');
  }

  function getRoleBadgeVariant(role: string): 'default' | 'secondary' | 'outline' {
    if (role === 'owner') return 'default';
    if (role === 'admin') return 'secondary';
    return 'outline';
  }

  function getRoleIcon(role: string) {
    if (role === 'owner') return Crown;
    if (role === 'admin') return Shield;
    return Users;
  }

  function roleIconClass(role: string): string {
    if (role === 'owner') return 'text-warning-text';
    if (role === 'admin') return 'text-info-text';
    return 'text-muted-foreground';
  }

  function formatExpiresIn(date: Date | string): string {
    const d = date instanceof Date ? date : new Date(date);
    const now = new Date();
    const diff = d.getTime() - now.getTime();
    const days = Math.floor(diff / (1000 * 60 * 60 * 24));
    const hours = Math.floor((diff % (1000 * 60 * 60 * 24)) / (1000 * 60 * 60));

    if (diff < 0) return 'Expired';
    if (days === 0) return `${hours}h left`;
    if (days === 1) return '1 day left';
    return `${days} days left`;
  }

  let isOwner = $derived(currentOrg?.role === 'owner');
  let canManage = $derived(currentOrg ? canManageMembers(currentOrg.role) : false);
  let currentUserId = $derived(user?.id);

  function hasMenuActions(member: OrganizationMemberWithUser): boolean {
    return isOwner || (currentOrg?.role === 'admin' && member.role === 'member');
  }

  // Snippets declared in the template are typed loosely by svelte-check.
  const memberSnip = (s: unknown) => s as Snippet<[OrganizationMemberWithUser]>;
  const inviteSnip = (s: unknown) => s as Snippet<[PendingInvitation]>;

  const memberColumns = $derived<DataTableColumn<OrganizationMemberWithUser>[]>([
    { key: 'member', header: 'Member', main: true, cell: memberSnip(memberCell) },
    { key: 'role', header: 'Role', priority: 1, fold: 'plain', cell: memberSnip(roleCell) },
    { key: 'joined', header: 'Joined', priority: 2, cell: memberSnip(joinedCell) },
    ...(canManage ? [{ key: 'actions', header: 'Actions', cell: memberSnip(memberActions) }] : []),
  ]);

  const inviteColumns: DataTableColumn<PendingInvitation>[] = [
    { key: 'email', header: 'Email', main: true, cell: inviteSnip(emailCell) },
    { key: 'role', header: 'Role', priority: 1, fold: 'plain', cell: inviteSnip(inviteRoleCell) },
    { key: 'inviter', header: 'Invited by', priority: 3, cell: inviteSnip(inviterCell) },
    { key: 'expires', header: 'Expires', priority: 2, cell: inviteSnip(expiresCell) },
    { key: 'actions', header: 'Actions', cell: inviteSnip(inviteActions) },
  ];
</script>

<svelte:head>
  <title>Members - LogTide</title>
</svelte:head>

{#snippet memberCell(member: OrganizationMemberWithUser)}
  <div class="flex min-w-0 items-center gap-3">
    <Avatar name={member.user.name} email={member.user.email} />
    <div class="min-w-0">
      <div class="flex flex-wrap items-center gap-x-2 font-medium">
        {member.user.name}
        {#if member.userId === currentUserId}
          <Badge variant="outline" class="text-xs">You</Badge>
        {/if}
      </div>
      <div class="truncate text-xs text-muted-foreground">{member.user.email}</div>
    </div>
  </div>
{/snippet}

{#snippet roleCell(member: OrganizationMemberWithUser)}
  {@const RoleIcon = getRoleIcon(member.role)}
  <span class="inline-flex items-center gap-2">
    <RoleIcon class="w-4 h-4 {roleIconClass(member.role)}" aria-hidden="true" />
    <Badge variant={getRoleBadgeVariant(member.role)}>{roleLabel(member.role)}</Badge>
  </span>
{/snippet}

{#snippet joinedCell(member: OrganizationMemberWithUser)}
  <span class="text-muted-foreground"><Timestamp value={member.createdAt} precision="minute" /></span>
{/snippet}

{#snippet memberActions(member: OrganizationMemberWithUser)}
  {@const isCurrentUser = member.userId === currentUserId}
  {@const isMemberOwner = member.role === 'owner'}
  {#if !isMemberOwner && !isCurrentUser && hasMenuActions(member)}
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label="Member actions for {member.user.name}"
        class={cn(buttonVariants({ variant: 'ghost', size: 'icon' }), 'h-8 w-8')}
      >
        <MoreHorizontal class="w-4 h-4" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {#if isOwner}
          {#if member.role === 'member'}
            <DropdownMenuItem onclick={() => handleUpdateMemberRole(member.id, 'admin')}>
              <Shield class="w-4 h-4 mr-2" aria-hidden="true" />
              Promote to admin
            </DropdownMenuItem>
          {:else if member.role === 'admin'}
            <DropdownMenuItem onclick={() => handleUpdateMemberRole(member.id, 'member')}>
              <Users class="w-4 h-4 mr-2" aria-hidden="true" />
              Demote to member
            </DropdownMenuItem>
          {/if}
          <DropdownMenuItem
            onclick={() => {
              memberToTransfer = member;
              transferOpen = true;
            }}
          >
            <ArrowRightLeft class="w-4 h-4 mr-2" aria-hidden="true" />
            Transfer ownership
          </DropdownMenuItem>
          <DropdownMenuSeparator />
        {/if}
        <DropdownMenuItem
          onclick={() => {
            memberToRemove = member;
            removeOpen = true;
          }}
          class="text-destructive-text focus:text-destructive-text"
        >
          <Trash2 class="w-4 h-4 mr-2" aria-hidden="true" />
          Remove from organization
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  {:else if isCurrentUser && !isMemberOwner}
    <Button
      variant="ghost"
      size="icon"
      aria-label="Leave organization"
      onclick={() => (confirmLeaveOpen = true)}
      class="h-8 w-8 text-muted-foreground hover:text-destructive-text"
    >
      <LogOut class="w-4 h-4" aria-hidden="true" />
    </Button>
  {/if}
{/snippet}

{#snippet emailCell(invitation: PendingInvitation)}
  <span class="flex min-w-0 items-center gap-2">
    <Mail class="w-4 h-4 shrink-0 text-muted-foreground" aria-hidden="true" />
    <span class="min-w-0 font-medium">{invitation.email}</span>
  </span>
{/snippet}

{#snippet inviteRoleCell(invitation: PendingInvitation)}
  <Badge variant={getRoleBadgeVariant(invitation.role)}>{roleLabel(invitation.role)}</Badge>
{/snippet}

{#snippet inviterCell(invitation: PendingInvitation)}
  <span class="text-muted-foreground">{invitation.inviterName ?? 'Deleted user'}</span>
{/snippet}

{#snippet expiresCell(invitation: PendingInvitation)}
  <span class="inline-flex items-center gap-1 text-muted-foreground">
    <Clock class="w-3 h-3" aria-hidden="true" />
    {formatExpiresIn(invitation.expiresAt)}
  </span>
{/snippet}

{#snippet inviteActions(invitation: PendingInvitation)}
  <span class="inline-flex items-center gap-1">
    <Button
      variant="ghost"
      size="icon"
      class="h-8 w-8"
      onclick={() => handleResendInvitation(invitation.id)}
      aria-label="Resend invitation"
      title="Resend invitation"
    >
      <RefreshCw class="w-4 h-4" aria-hidden="true" />
    </Button>
    <Button
      variant="ghost"
      size="icon"
      class="h-8 w-8 text-destructive-text hover:text-destructive-text"
      onclick={() => handleRevokeInvitation(invitation.id)}
      aria-label="Revoke invitation"
      title="Revoke invitation"
    >
      <X class="w-4 h-4" aria-hidden="true" />
    </Button>
  </span>
{/snippet}

<div class="space-y-6">
  <PageHeader
    title="Members"
    appliesTo="organization"
    description="Manage members and invitations for this organization."
  >
    {#snippet actions()}
      {#if canManage}
        <Button {@attach shortcutKey(PAGE_KEYS.create, 'Invite member')} onclick={() => (inviteDialogOpen = true)} class="gap-2">
          <UserPlus class="w-4 h-4" aria-hidden="true" />
          Invite member
        </Button>
      {/if}
    {/snippet}
  </PageHeader>

  <Tabs value="members" class="w-full">
    <TabsList class="grid w-full grid-cols-2 mb-4">
      <TabsTrigger value="members">
        Members{membersError && members.length === 0 ? '' : ` (${members.length})`}
      </TabsTrigger>
      {#if canManage}
        <TabsTrigger value="invitations">
          Pending invitations{invitationsError && pendingInvitations.length === 0 ? '' : ` (${pendingInvitations.length})`}
        </TabsTrigger>
      {:else}
        <TabsTrigger value="invitations" disabled>
          Pending invitations
        </TabsTrigger>
      {/if}
    </TabsList>

    <TabsContent value="members">
      {#if membersError && !loadingMembers}
        {#if members.length > 0}
          <div class="mb-3"><LoadError message="Could not load members" onRetry={loadMembers} /></div>
        {:else}
          <EmptyState variant="error" title="Could not load members" description={membersError}>
            {#snippet actions()}
              <Button variant="outline" size="sm" onclick={loadMembers}>Retry</Button>
            {/snippet}
          </EmptyState>
        {/if}
      {/if}
      {#if loadingMembers}
        <ListPanel label="Members" noun={['member', 'members']} loading><SkeletonTable rows={5} columns={4} /></ListPanel>
      {:else if membersError && members.length === 0}
        <!-- the error above stands in for the list -->
      {:else if members.length === 0}
        <div class="text-center py-8">
          <Users class="w-12 h-12 mx-auto mb-4 text-muted-foreground" aria-hidden="true" />
          <p class="text-sm text-muted-foreground">No members found</p>
        </div>
      {:else}
        <ListPanel label="Members" count={members.length} noun={['member', 'members']}>
          <DataTable label="Members" columns={memberColumns} rows={members} rowKey={(m: OrganizationMemberWithUser) => m.id} />
        </ListPanel>
      {/if}
    </TabsContent>

    <TabsContent value="invitations">
      {#if invitationsError && !loadingInvitations}
        {#if pendingInvitations.length > 0}
          <div class="mb-3"><LoadError message="Could not load invitations" onRetry={loadInvitations} /></div>
        {:else}
          <EmptyState variant="error" title="Could not load invitations" description={invitationsError}>
            {#snippet actions()}
              <Button variant="outline" size="sm" onclick={loadInvitations}>Retry</Button>
            {/snippet}
          </EmptyState>
        {/if}
      {/if}
      {#if loadingInvitations}
        <ListPanel label="Pending invitations" noun={['pending invitation', 'pending invitations']} loading><SkeletonTable rows={3} columns={5} /></ListPanel>
      {:else if invitationsError && pendingInvitations.length === 0}
        <!-- the error above stands in for the list -->
      {:else if pendingInvitations.length === 0}
        <div class="text-center py-8">
          <Mail class="w-12 h-12 mx-auto mb-4 text-muted-foreground" aria-hidden="true" />
          <p class="text-sm text-muted-foreground">No pending invitations</p>
          <Button onclick={() => (inviteDialogOpen = true)} variant="outline" class="mt-4 gap-2">
            <UserPlus class="w-4 h-4" aria-hidden="true" />
            Invite someone
          </Button>
        </div>
      {:else}
        <ListPanel label="Pending invitations" count={pendingInvitations.length} noun={['pending invitation', 'pending invitations']}>
          <DataTable label="Pending invitations" columns={inviteColumns} rows={pendingInvitations} rowKey={(i: PendingInvitation) => i.id} />
        </ListPanel>
      {/if}
    </TabsContent>
  </Tabs>

  <details class="group rounded-lg border border-border bg-card" data-testid="role-help">
    <summary class="flex cursor-pointer list-none items-center gap-2 px-4 py-3 text-sm font-medium">
      <ChevronRight class="h-4 w-4 transition-transform group-open:rotate-90" aria-hidden="true" />
      What each role can do
    </summary>
    <div class="px-4 pb-4">
      <RoleCapabilitiesTable />
    </div>
  </details>
</div>

<InviteMemberDialog bind:open={inviteDialogOpen} onSubmit={handleInvite} inviterRole={currentOrg?.role ?? null} />

<ConfirmDialog
  bind:open={removeOpen}
  title="Remove member"
  description={`${memberToRemove?.user.name ?? 'This member'} will lose access to all projects and data immediately.`}
  confirmLabel="Remove member"
  onConfirm={handleRemoveMember}
/>

<ConfirmDialog
  bind:open={transferOpen}
  title="Transfer ownership"
  description={`You will become an admin. ${memberToTransfer?.user.name ?? 'The new owner'} becomes the owner and only they can transfer ownership again.`}
  confirmLabel="Transfer ownership"
  requireText={currentOrg?.name}
  onConfirm={handleTransferOwnership}
/>

<ConfirmDialog
  bind:open={confirmLeaveOpen}
  title="Leave organization"
  description={`You will lose access to ${currentOrg?.name ?? 'this organization'} and all its data immediately. To rejoin, you need to be invited again.`}
  confirmLabel="Leave organization"
  onConfirm={handleLeaveOrganization}
/>
