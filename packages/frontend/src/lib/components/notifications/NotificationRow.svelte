<!-- One notification, or several alike in a row, in the panel of the bell (`compact`) and on the notifications page. -->
<script lang="ts">
  import type { Snippet } from 'svelte';
  import type { Notification } from '$lib/api/notifications';
  import { notificationIcon, notificationTone } from '$lib/utils/notifications';
  import { formatTimestamp } from '$lib/utils/datetime';
  import { displayPreferences } from '$lib/stores/display-preferences';
  import { Button } from '$lib/components/ui/button';
  import IconTip from '$lib/components/app/IconTip.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import Check from '@lucide/svelte/icons/check';
  import Mail from '@lucide/svelte/icons/mail';
  import Trash2 from '@lucide/svelte/icons/trash-2';

  interface Props {
    /** The one shown: the newest of its group. */
    notification: Notification;
    /** How many alike this row stands for. */
    times?: number;
    showOrganization?: boolean;
    /** Narrow: relative time, short message, actions on hover and focus. Otherwise the clock time, under a day heading. */
    compact?: boolean;
    selected?: boolean;
    /** Before the row: a checkbox. */
    leading?: Snippet;
    onOpen: () => void;
    onMark: (read: boolean) => void;
    onDelete: () => void;
  }

  let {
    notification: n,
    times = 1,
    showOrganization = false,
    compact = false,
    selected = false,
    leading,
    onOpen,
    onMark,
    onDelete,
  }: Props = $props();

  const Icon = $derived(notificationIcon(n.type));
  const place = $derived([showOrganization && n.organizationName, n.projectName].filter(Boolean).join(' / '));
  const clock = $derived.by(() => {
    $displayPreferences;
    return formatTimestamp(n.createdAt, { precision: 'minute', withDate: false });
  });
  // Where nothing can hover, the actions keep a place of their own beside the text.
  const actionsClass = $derived(
    compact
      ? 'absolute right-2 top-1 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:static [@media(hover:none)]:opacity-100'
      : 'pt-1.5'
  );
  const timeClass = $derived(
    compact ? 'group-hover:invisible group-focus-within:invisible [@media(hover:none)]:!visible' : ''
  );
</script>

{#snippet action(label: string, Glyph: typeof Check, run: () => void)}
  <IconTip {label}>
    {#snippet trigger({ props })}
      <Button
        {...props}
        variant="ghost"
        size="icon"
        class="text-muted-foreground {compact ? 'size-7 [@media(hover:none)]:size-10' : 'size-8 max-md:size-11'}"
        aria-label="{label}: {n.title}"
        onclick={run}
      >
        <Glyph aria-hidden="true" />
      </Button>
    {/snippet}
  </IconTip>
{/snippet}

<li
  class="group relative flex items-start border-b last:border-b-0 hover:bg-muted/50 {selected ? 'bg-muted/50' : ''}"
  data-list-row={compact ? undefined : ''}
  data-notification
>
  {@render leading?.()}
  <button
    type="button"
    data-list-open
    class="flex min-w-0 flex-1 items-start gap-2 px-3 py-2.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
    onclick={onOpen}
  >
    <span class="mt-1.5 size-2 shrink-0 rounded-full {n.read ? '' : 'bg-primary'}" aria-hidden="true"></span>
    <Icon class="mt-0.5 size-4 shrink-0 {notificationTone(n)}" aria-hidden="true" />
    <span class="min-w-0 flex-1">
      <!-- On a phone the page leaves the text little room: the time goes under the title. -->
      <span class="flex items-baseline gap-2 text-sm {compact ? '' : 'max-md:flex-wrap max-md:gap-y-0'}" data-title-line>
        <span class="min-w-0 {compact ? 'truncate' : 'break-words max-md:basis-full'} {n.read ? '' : 'font-semibold'}">
          {#if !n.read}<span class="sr-only">Unread: </span>{/if}{n.title}
        </span>
        {#if times > 1}<span class="shrink-0 text-xs text-muted-foreground">{times} times</span>{/if}
        <span class="ml-auto shrink-0 whitespace-nowrap text-xs text-muted-foreground {compact ? '' : 'max-md:ml-0'} {timeClass}">
          {#if compact}
            <Timestamp value={n.createdAt} relative />
          {:else}
            <time datetime={new Date(n.createdAt).toISOString()} title={formatTimestamp(n.createdAt, { withZone: true })}>{clock}</time>
          {/if}
        </span>
      </span>
      <span class="mt-0.5 break-words text-muted-foreground {compact ? 'line-clamp-2 text-xs' : 'block text-sm'}">{n.message}</span>
      {#if place}<span class="mt-0.5 block truncate text-xs text-muted-foreground">{place}</span>{/if}
    </span>
  </button>
  <div class="flex shrink-0 pr-1 {actionsClass}">
    {#if !n.read}
      {@render action('Mark as read', Check, () => onMark(true))}
    {:else if !compact}
      {@render action('Mark as unread', Mail, () => onMark(false))}
    {/if}
    {@render action('Delete', Trash2, onDelete)}
  </div>
</li>
