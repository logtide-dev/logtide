<script lang="ts">
  import { untrack } from "svelte";
  import { goto } from "$app/navigation";
  import { authStore } from "$lib/stores/auth";
  import { currentOrganization } from "$lib/stores/organization";
  import { toastStore } from "$lib/stores/toast";
  import { NotificationsAPI, type Notification } from "$lib/api/notifications";
  import { DropdownMenu as DropdownMenuPrimitive } from "bits-ui";
  import DropdownMenuContent from "$lib/components/ui/dropdown-menu/dropdown-menu-content.svelte";
  import DropdownMenuItem from "$lib/components/ui/dropdown-menu/dropdown-menu-item.svelte";
  import DropdownMenuLabel from "$lib/components/ui/dropdown-menu/dropdown-menu-label.svelte";
  import DropdownMenuSeparator from "$lib/components/ui/dropdown-menu/dropdown-menu-separator.svelte";
  import { Badge } from "$lib/components/ui/badge";
  import ConfirmDialog from "$lib/components/app/ConfirmDialog.svelte";
  import Bell from "@lucide/svelte/icons/bell";
  import Building2 from "@lucide/svelte/icons/building-2";
  import FolderKanban from "@lucide/svelte/icons/folder-kanban";
  import X from "@lucide/svelte/icons/x";
  import { formatRelative } from "$lib/utils/datetime";
  import { startVisiblePolling } from "$lib/utils/visible-polling";
  import { notificationIcon, openNotification } from "$lib/utils/notifications";

  const DropdownMenu = DropdownMenuPrimitive.Root;
  const DropdownMenuTrigger = DropdownMenuPrimitive.Trigger;

  /** One cheap request per visible tab; spread so tabs do not ask together. */
  const POLL_MS = 60_000;
  const JITTER_MS = 10_000;

  let token = $state<string | null>(null);
  let notifications = $state<Notification[]>([]);
  let unreadCount = $state(0);
  let loading = $state(false);
  let loadFailed = $state(false);
  let menuOpen = $state(false);
  let confirmOpen = $state(false);
  let announcement = $state("");
  let currentTime = $state(new Date());

  // What the list on screen was loaded for.
  let latestUnreadId: string | null = null;
  let newest: string | null = null;
  let request = 0;
  let checking = false;
  let stopPolling = () => {};

  const badge = $derived(unreadCount > 99 ? "99+" : String(unreadCount));

  $effect(() => authStore.subscribe((state) => (token = state.token)));

  $effect(() => {
    if (!token) return;
    const poll = startVisiblePolling(() => {
      currentTime = new Date();
      void check();
    }, POLL_MS + Math.random() * JITTER_MS);
    stopPolling = poll;
    untrack(() => void load());
    return () => {
      poll();
      // Another user must never see what was loaded for this one.
      request++;
      notifications = [];
      unreadCount = 0;
      loadFailed = false;
      latestUnreadId = null;
      newest = null;
      checking = false;
      announcement = "";
    };
  });

  const api = () => new NotificationsAPI(() => token);

  /** The session is gone: asking again cannot work until another one starts. */
  function stopIfSignedOut(error: unknown) {
    if ((error as { status?: number }).status === 401) stopPolling();
  }

  async function load(): Promise<boolean> {
    if (!token) return false;
    const mine = ++request;
    loading = true;
    try {
      const response = await api().getNotifications({ limit: 10 });
      if (mine !== request) return false;
      notifications = response.notifications;
      unreadCount = response.unreadCount;
      loadFailed = false;
      newest = response.newest;
      latestUnreadId = response.notifications.find((n) => !n.read)?.id ?? latestUnreadId;
    } catch (e) {
      console.error("Failed to load notifications:", e);
      stopIfSignedOut(e);
      if (mine === request) loadFailed = true;
      return false;
    } finally {
      if (mine === request) loading = false;
    }
    return true;
  }

  async function check() {
    // A slow answer is waited for, not asked again.
    if (checking) return;
    checking = true;
    const mine = request;
    try {
      const summary = await api().getSummary();
      if (mine !== request) return;
      const changed =
        summary.unreadCount !== Math.min(unreadCount, 100) ||
        (summary.latestUnreadId !== null && summary.latestUnreadId !== latestUnreadId);
      if (!changed) return;
      const grew = summary.unreadCount > unreadCount;
      // Only what was really loaded counts as seen: otherwise the next tick tries again.
      if (!(await load())) return;
      latestUnreadId = summary.latestUnreadId;
      if (grew) {
        announcement = `${summary.unreadCount} unread notification${summary.unreadCount === 1 ? "" : "s"}`;
      }
    } catch (e) {
      stopIfSignedOut(e);
    } finally {
      checking = false;
    }
  }

  async function change(action: () => Promise<void>, failure: string) {
    if (!token) return;
    try {
      await action();
      await load();
    } catch (e) {
      console.error(failure, e);
      toastStore.error(failure);
    }
  }

  function select(notification: Notification) {
    if (!notification.read) {
      void change(() => api().markAsRead(notification.id), "Failed to mark notification as read");
    }
    openNotification(notification, $currentOrganization?.id);
  }

  async function deleteAll() {
    try {
      await api().deleteAllNotifications({ before: newest ?? undefined });
    } catch (e) {
      toastStore.error("Failed to delete all notifications");
      throw e;
    }
    await load();
    toastStore.success("All notifications deleted");
  }
</script>

<span class="sr-only" role="status">{announcement}</span>

<DropdownMenu
  bind:open={menuOpen}
  onOpenChange={(open) => {
    if (open) {
      currentTime = new Date();
      void load();
    }
  }}
>
  <DropdownMenuTrigger
    class="inline-flex items-center justify-center gap-2 whitespace-nowrap rounded-md text-sm font-medium ring-offset-background transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:pointer-events-none disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:size-4 [&_svg]:shrink-0 hover:bg-accent hover:text-accent-foreground h-10 w-10 relative"
    aria-label={unreadCount > 0 ? `Notifications, ${badge} unread` : "Notifications"}
  >
    <Bell class="w-5 h-5" />
    {#if unreadCount > 0}
      <Badge
        variant="destructive"
        class="absolute -top-1 -right-1 h-5 min-w-5 flex items-center justify-center px-1 py-0 text-xs"
      >
        {badge}
      </Badge>
    {/if}
  </DropdownMenuTrigger>
  <DropdownMenuContent align="end" class="w-96 max-w-[calc(100vw-2rem)]">
    <DropdownMenuLabel class="px-4 py-2">Notifications</DropdownMenuLabel>
    <DropdownMenuSeparator />
    <div class="max-h-[400px] overflow-y-auto">
      {#if loading && notifications.length === 0}
        <div class="py-8 text-center">
          <p class="text-sm text-muted-foreground">Loading notifications...</p>
        </div>
      {:else if loadFailed && notifications.length === 0}
        <div class="px-4 pt-6 pb-2 text-center">
          <p class="text-sm text-destructive-text" role="alert">Could not load notifications</p>
        </div>
        <DropdownMenuItem class="cursor-pointer justify-center" closeOnSelect={false} onSelect={() => void load()}>
          Try again
        </DropdownMenuItem>
      {:else if notifications.length === 0}
        <div class="py-8 text-center">
          <Bell class="w-12 h-12 mx-auto mb-2 text-muted-foreground opacity-50" />
          <p class="text-sm text-muted-foreground">No notifications</p>
        </div>
      {:else}
        {#each notifications as notification (notification.id)}
          {@const Icon = notificationIcon(notification.type)}
          <DropdownMenuItem
            onclick={() => select(notification)}
            class="cursor-pointer flex-col items-start gap-2 px-4 py-3 mb-1 relative group hover:bg-accent/30 transition-colors {!notification.read
              ? 'bg-accent/50'
              : ''}"
          >
            <div class="flex items-start gap-3 w-full">
              <div class="mt-0.5">
                <Icon class="w-4 h-4 {notification.type === 'alert' ? 'text-destructive-text' : 'text-primary'}" />
              </div>
              <div class="flex-1 min-w-0">
                <div class="flex items-start justify-between gap-2">
                  <p class="text-sm font-medium text-foreground line-clamp-1">
                    {#if !notification.read}<span class="sr-only">Unread: </span>{/if}{notification.title}
                  </p>
                  <div class="flex items-center gap-1">
                    {#if !notification.read}
                      <div class="w-2 h-2 rounded-full bg-destructive flex-shrink-0 mt-1.5" aria-hidden="true"></div>
                    {/if}
                    <button
                      onclick={(e) => {
                        e.stopPropagation();
                        void change(
                          () => api().deleteNotification(notification.id),
                          "Failed to delete notification",
                        );
                      }}
                      class="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity p-1 hover:bg-destructive/20 rounded"
                      title="Delete notification"
                      aria-label="Delete notification"
                    >
                      <X class="w-3 h-3 text-destructive-text" />
                    </button>
                  </div>
                </div>
                <p class="text-xs text-muted-foreground line-clamp-2 mt-0.5">{notification.message}</p>
                {#if notification.organizationName || notification.projectName}
                  <div class="flex items-center gap-1 mt-1 text-xs text-muted-foreground">
                    {#if notification.organizationName}
                      <Building2 class="w-3 h-3" />
                      <span>{notification.organizationName}</span>
                    {/if}
                    {#if notification.projectName}
                      {#if notification.organizationName}<span aria-hidden="true">•</span>{/if}
                      <FolderKanban class="w-3 h-3" />
                      <span>{notification.projectName}</span>
                    {/if}
                  </div>
                {/if}
                <p class="text-xs text-muted-foreground mt-1">
                  {formatRelative(notification.createdAt, currentTime)}
                </p>
              </div>
            </div>
          </DropdownMenuItem>
        {/each}
      {/if}
    </div>
    <DropdownMenuSeparator />
    <DropdownMenuItem class="cursor-pointer" onclick={() => goto("/dashboard/notifications")}>
      All notifications
    </DropdownMenuItem>
    {#if unreadCount > 0}
      <DropdownMenuItem
        class="cursor-pointer"
        onclick={() => change(() => api().markAllAsRead(), "Failed to mark all as read")}
      >
        Mark all as read
      </DropdownMenuItem>
    {/if}
    {#if notifications.length > 0}
      <DropdownMenuItem
        class="cursor-pointer text-destructive-text"
        disabled={loading}
        onclick={() => (confirmOpen = true)}
      >
        Delete all
      </DropdownMenuItem>
    {/if}
  </DropdownMenuContent>
</DropdownMenu>

<ConfirmDialog
  bind:open={confirmOpen}
  title="Delete all notifications?"
  description="Your notifications are deleted, in all organizations. Any that arrive after this list was loaded are kept. This cannot be undone."
  confirmLabel="Delete all"
  onConfirm={deleteAll}
/>
