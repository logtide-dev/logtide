<script lang="ts">
  import { tick, untrack } from "svelte";
  import { authStore } from "$lib/stores/auth";
  import { currentOrganization, organizationStore } from "$lib/stores/organization";
  import { toastStore } from "$lib/stores/toast";
  import { NotificationsAPI, type Notification } from "$lib/api/notifications";
  import * as Popover from "$lib/components/ui/popover";
  import * as Tabs from "$lib/components/ui/tabs";
  import { Badge } from "$lib/components/ui/badge";
  import { Button } from "$lib/components/ui/button";
  import IconTip from "$lib/components/app/IconTip.svelte";
  import NotificationRow from "$lib/components/notifications/NotificationRow.svelte";
  import Bell from "@lucide/svelte/icons/bell";
  import CheckCheck from "@lucide/svelte/icons/check-check";
  import Settings from "@lucide/svelte/icons/settings";
  import { startVisiblePolling } from "$lib/utils/visible-polling";
  import { announceChange, groupRepeats, onChangeBy, openNotification } from "$lib/utils/notifications";

  /** One cheap request per visible tab; spread so tabs do not ask together. */
  const POLL_MS = 60_000;
  const JITTER_MS = 10_000;
  const LIMIT = 20;

  type View = "unread" | "all";
  type Lists = Record<View, Notification[] | null>;
  const VIEWS: { id: View; label: string }[] = [
    { id: "unread", label: "Unread" },
    { id: "all", label: "All" },
  ];

  let token = $state<string | null>(null);
  /** Null until a view is loaded. */
  let lists = $state.raw<Lists>({ unread: null, all: null });
  let view = $state<View>("unread");
  let unreadCount = $state(0);
  let loadFailed = $state(false);
  let open = $state(false);
  let announcement = $state("");
  let panel = $state<HTMLElement | null>(null);

  // What the list on screen was loaded for.
  let latestUnreadId: string | null = null;
  let newest: string | null = null;
  let request = 0;
  let checking = false;
  /** Changes on their way to the server: a summary asked meanwhile would undo them on screen. */
  let changing = 0;
  let stopPolling = () => {};

  const badge = $derived(unreadCount > 99 ? "99+" : String(unreadCount));
  const manyOrganizations = $derived($organizationStore.organizations.length > 1);

  $effect(() => authStore.subscribe((state) => (token = state.token)));

  $effect(() => {
    if (!token) return;
    const poll = startVisiblePolling(() => void check(), POLL_MS + Math.random() * JITTER_MS);
    stopPolling = poll;
    untrack(() => void load());
    const unsubscribe = onChangeBy("page", () => void load());
    return () => {
      poll();
      unsubscribe();
      // Another user must never see what was loaded for this one.
      request++;
      lists = { unread: null, all: null };
      unreadCount = 0;
      loadFailed = false;
      latestUnreadId = null;
      newest = null;
      checking = false;
      announcement = "";
    };
  });

  // The panel takes the focus, not its first button: Enter pressed twice must not mark everything.
  $effect(() => {
    if (open) panel?.focus();
  });

  const api = () => new NotificationsAPI(() => token);

  /** The session is gone: asking again cannot work until another one starts. */
  function stopIfSignedOut(error: unknown) {
    if ((error as { status?: number }).status === 401) stopPolling();
  }

  async function load(): Promise<boolean> {
    if (!token) return false;
    const mine = ++request;
    const asked = view;
    try {
      const response = await api().getNotifications({ limit: LIMIT, unreadOnly: asked === "unread" });
      if (mine !== request) return false;
      lists = { ...lists, [asked]: response.notifications };
      unreadCount = response.unreadCount;
      loadFailed = false;
      newest = response.newest;
      latestUnreadId = response.notifications.find((n) => !n.read)?.id ?? latestUnreadId;
    } catch (e) {
      console.error("Failed to load notifications:", e);
      stopIfSignedOut(e);
      if (mine === request) loadFailed = true;
      return false;
    }
    return true;
  }

  async function check() {
    // A slow answer is waited for, not asked again.
    if (checking || changing > 0) return;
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

  /** Shows the change at once, then makes it; if that fails the panel goes back to what it was. */
  async function change(show: (list: Notification[]) => Notification[], unread: number, action: () => Promise<void>, failure: string) {
    if (!token) return;
    const before = { lists, unreadCount };
    const row = focusedRow();
    // What is being loaded now was read before the change.
    const mine = ++request;
    lists = { unread: lists.unread && show(lists.unread), all: lists.all && show(lists.all) };
    unreadCount = unread;
    void keepFocus(row);
    changing++;
    try {
      await action();
      announceChange("bell");
    } catch (e) {
      console.error(failure, e);
      toastStore.error(failure);
      if (mine === request) ({ lists, unreadCount } = before);
    } finally {
      changing--;
    }
    // With another change still on its way, the last one loads the list.
    if (changing > 0) return;
    await load();
    await keepFocus(row);
  }

  const rows = () => [...(panel?.querySelectorAll<HTMLElement>("[data-notification]") ?? [])];
  const focusedRow = () => rows().findIndex((row) => row.contains(document.activeElement));

  /** The button that was pressed may be gone or disabled: the focus goes to the row now in its place. */
  async function keepFocus(row: number) {
    await tick();
    if (!open || !panel) return;
    const active = document.activeElement;
    const lost = !active || active === document.body || active.matches(":disabled") || (row >= 0 && active === panel);
    if (!lost) return;
    const left = rows();
    const next = row < 0 ? undefined : left[Math.min(row, left.length - 1)];
    (next?.querySelector<HTMLElement>("[data-list-open]") ?? panel).focus();
  }

  function markRead(group: Notification[]) {
    const ids = group.filter((n) => !n.read).map((n) => n.id);
    if (ids.length === 0) return;
    void change(
      (list) => list.map((n) => (ids.includes(n.id) ? { ...n, read: true } : n)),
      Math.max(0, unreadCount - ids.length),
      () => api().mark(ids, true),
      ids.length === 1 ? "Failed to mark notification as read" : "Failed to mark notifications as read",
    );
  }

  function markAll() {
    void change(
      (list) => list.map((n) => (n.read ? n : { ...n, read: true })),
      0,
      () => api().markAllAsRead({ before: newest ?? undefined }),
      "Failed to mark all as read",
    );
  }

  function remove(group: Notification[]) {
    const ids = group.map((n) => n.id);
    void change(
      (list) => list.filter((n) => !ids.includes(n.id)),
      Math.max(0, unreadCount - group.filter((n) => !n.read).length),
      () => api().deleteNotifications(ids),
      ids.length === 1 ? "Failed to delete notification" : "Failed to delete notifications",
    );
  }

  function select(group: Notification[]) {
    open = false;
    markRead(group);
    openNotification(group[0], $currentOrganization?.id);
  }

  function show(next: View) {
    view = next;
    void load();
  }
</script>

<span class="sr-only" role="status">{announcement}</span>

<Popover.Root
  bind:open
  onOpenChange={(next) => {
    if (next) show(unreadCount > 0 ? "unread" : "all");
  }}
>
  <Popover.Trigger
    class="relative inline-flex h-10 w-10 items-center justify-center rounded-md ring-offset-background transition-colors hover:bg-accent hover:text-accent-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
    aria-label={unreadCount > 0 ? `Notifications, ${badge} unread` : "Notifications"}
  >
    <Bell class="size-5" aria-hidden="true" />
    {#if unreadCount > 0}
      <Badge
        variant="destructive"
        class="absolute -top-1 -right-1 h-5 min-w-5 flex items-center justify-center px-1 py-0 text-xs"
      >
        {badge}
      </Badge>
    {/if}
  </Popover.Trigger>
  <Popover.Content
    bind:ref={panel}
    role="dialog"
    aria-label="Notifications"
    align="end"
    class="flex w-[25rem] flex-col overflow-hidden p-0"
    onOpenAutoFocus={(e: Event) => e.preventDefault()}
  >
    <div class="flex items-center gap-2 py-2 pl-4 pr-2">
      <h2 class="text-sm font-semibold">Notifications</h2>
      {#if unreadCount > 0}
        <span class="text-xs tabular-nums text-muted-foreground">{unreadCount.toLocaleString("en-US")} unread</span>
      {/if}
      <Button variant="ghost" size="sm" class="ml-auto h-8 px-2 text-xs max-md:h-11" disabled={unreadCount === 0} onclick={markAll}>
        <CheckCheck aria-hidden="true" />
        Mark all as read
      </Button>
    </div>
    <Tabs.Root value={view} onValueChange={(v) => show(v as View)} class="flex min-h-0 flex-col">
      <div class="border-b px-4 pb-2">
        <Tabs.List class="h-8 p-0.5 max-md:h-11" aria-label="Which notifications">
          {#each VIEWS as v (v.id)}
            <Tabs.Trigger value={v.id} class="h-full px-3 py-0 text-xs">{v.label}</Tabs.Trigger>
          {/each}
        </Tabs.List>
      </div>
      {#each VIEWS as v (v.id)}
        <Tabs.Content value={v.id} class="mt-0 max-h-[26rem] min-h-0 overflow-y-auto focus-visible:ring-inset focus-visible:ring-offset-0">
          {#if view === v.id}{@render list(lists[v.id])}{/if}
        </Tabs.Content>
      {/each}
    </Tabs.Root>
    <div class="relative flex items-center justify-center border-t px-12 py-1.5">
      <Button variant="link" size="sm" class="h-8 max-md:h-11" href="/dashboard/notifications" onclick={() => (open = false)}>
        See all notifications
      </Button>
      <IconTip label="Notification settings">
        {#snippet trigger({ props })}
          <Button
            {...props}
            variant="ghost"
            size="icon"
            class="absolute right-2 size-8 text-muted-foreground max-md:size-11"
            href="/dashboard/settings/notifications/destinations"
            aria-label="Notification settings"
            onclick={() => (open = false)}
          >
            <Settings aria-hidden="true" />
          </Button>
        {/snippet}
      </IconTip>
    </div>
  </Popover.Content>
</Popover.Root>

{#snippet list(items: Notification[] | null)}
  {#if items === null && loadFailed}
    <div class="space-y-3 px-4 py-8 text-center">
      <p class="text-sm text-destructive-text" role="alert">Could not load notifications</p>
      <Button variant="outline" size="sm" onclick={() => void load()}>Try again</Button>
    </div>
  {:else if items === null}
    <p class="py-10 text-center text-sm text-muted-foreground">Loading notifications...</p>
  {:else if items.length === 0}
    <div class="px-4 py-10 text-center">
      {#if view === "unread"}
        <CheckCheck class="mx-auto mb-2 size-8 text-muted-foreground" aria-hidden="true" />
        <p class="text-sm font-medium">You are all caught up</p>
        <p class="mt-1 text-xs text-muted-foreground">New notifications will show up here.</p>
      {:else}
        <Bell class="mx-auto mb-2 size-8 text-muted-foreground" aria-hidden="true" />
        <p class="text-sm font-medium">No notifications yet</p>
        <p class="mt-1 text-xs text-muted-foreground">Alerts and other events will show up here.</p>
      {/if}
    </div>
  {:else}
    <ul>
      {#each groupRepeats(items) as group (group[0].id)}
        <NotificationRow
          compact
          notification={group[0]}
          times={group.length}
          showOrganization={manyOrganizations}
          onOpen={() => select(group)}
          onMark={() => markRead(group)}
          onDelete={() => remove(group)}
        />
      {/each}
    </ul>
  {/if}
{/snippet}
