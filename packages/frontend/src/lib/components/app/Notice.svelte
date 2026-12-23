<!--
  The one way to tell people something in place: a limit reached, a decision that waits, a load
  that failed. Do not draw a box with border-warning and bg-warning by hand.

  <Notice tone="warning" title="One address waits" text="Two sign-ins came from far apart.">
    {#snippet actions()}<Button size="sm" variant="outline" href="...">Decide</Button>{/snippet}
  </Notice>

  tone     info (default), warning, danger, success: sets the colour, the icon and the role
  text     plain text, or children for anything richer
  actions  real buttons, small and outline or ghost; at the right, below the text when it is narrow
  compact  for cards, panels and dialogs
  bar      the full width strip on top of the app
  role     danger is an "alert" (read out at once), the others are a "status"; pass it to change it

  Actions and links, everywhere in the app:
  - Something that acts is a Button (outline or ghost, small), never an underlined word.
  - Going to another page from a card or a panel is a GoLink, at a fixed place of the card.
  - What leads out of a Notice is a Button in its actions.
  - Links stay links in a table, and in a sentence when they name the page they lead to.
-->
<script lang="ts" module>
  export type NoticeTone = 'info' | 'warning' | 'danger' | 'success';
</script>

<script lang="ts">
  import type { Component, Snippet } from 'svelte';
  import type { HTMLAttributes } from 'svelte/elements';
  import Info from '@lucide/svelte/icons/info';
  import TriangleAlert from '@lucide/svelte/icons/triangle-alert';
  import CircleAlert from '@lucide/svelte/icons/circle-alert';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import X from '@lucide/svelte/icons/x';
  import * as Alert from '$lib/components/ui/alert';
  import { cn } from '$lib/utils';

  interface Props extends Omit<HTMLAttributes<HTMLDivElement>, 'title'> {
    tone?: NoticeTone;
    title?: string;
    text?: string;
    /** Instead of the icon of the tone. */
    icon?: Component<{ class?: string }>;
    compact?: boolean;
    bar?: boolean;
    actions?: Snippet;
    /** Shows a close button. The caller hides the notice. */
    onDismiss?: () => void;
    dismissLabel?: string;
    children?: Snippet;
  }

  let {
    tone = 'info',
    title,
    text,
    icon,
    compact = false,
    bar = false,
    actions,
    onDismiss,
    dismissLabel = 'Dismiss',
    children,
    class: className,
    ...rest
  }: Props = $props();

  const TONES = {
    info: { box: 'border-info/40 bg-info/10', ink: 'text-info-text', icon: Info },
    warning: { box: 'border-warning/50 bg-warning/10', ink: 'text-warning-text', icon: TriangleAlert },
    danger: { box: 'border-destructive/50 bg-destructive/10', ink: 'text-destructive-text', icon: CircleAlert },
    success: { box: 'border-success/40 bg-success/10', ink: 'text-success-text', icon: CircleCheck },
  } as const;

  const look = $derived(TONES[tone]);
  const Icon = $derived(icon ?? look.icon);
</script>

<Alert.Root
  role={tone === 'danger' ? 'alert' : 'status'}
  data-tone={tone}
  {...rest}
  class={cn(
    'flex items-start gap-3 text-sm',
    look.box,
    look.ink,
    compact && 'gap-2 rounded-md px-3 py-2',
    bar && 'rounded-none border-x-0 border-t-0 px-4 py-2',
    className
  )}
>
  <!-- One line high, so the icon stays on the first line of the text. -->
  <span class="flex h-5 shrink-0 items-center" aria-hidden="true"><Icon class="size-4" /></span>
  <div class="flex min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-2">
    <div class="min-w-0 flex-1 basis-56 break-words">
      {#if title}<p class="font-medium leading-5">{title}</p>{/if}
      {#if text || children}
        <Alert.Description class={cn('leading-5 [&_p]:leading-5', title && 'mt-0.5')}>
          {#if text}<p>{text}</p>{/if}
          {@render children?.()}
        </Alert.Description>
      {/if}
    </div>
    {#if actions}
      <div class="flex max-w-full flex-wrap items-center gap-2 text-foreground">{@render actions()}</div>
    {/if}
  </div>
  {#if onDismiss}
    <button
      type="button"
      class="-my-0.5 -mr-1 inline-flex size-6 shrink-0 items-center justify-center rounded hover:bg-foreground/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-label={dismissLabel}
      onclick={onDismiss}
    >
      <X class="size-4" aria-hidden="true" />
    </button>
  {/if}
</Alert.Root>
