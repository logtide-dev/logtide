<script lang="ts">
  import Wrench from '@lucide/svelte/icons/wrench';
  import CopyButton from '$lib/components/app/CopyButton.svelte';
  import Markdown from '$lib/components/app/Markdown.svelte';
  import { Button } from '$lib/components/ui/button';
  import type { Conversation, ConversationMessage } from '@logtide/shared';

  interface Props {
    conversation: Conversation;
  }

  let { conversation }: Props = $props();

  /** A long chat repeats its whole history on every call: start from the recent part. */
  const RECENT = 12;
  const LONG_TEXT = 1200;
  const LONG_SYSTEM = 240;

  let showAll = $state(false);
  let expanded = $state<Record<string, boolean>>({});

  const system = $derived(conversation.input.filter((m) => m.role === 'system'));
  const history = $derived(conversation.input.filter((m) => m.role !== 'system'));
  const hidden = $derived(showAll ? 0 : Math.max(0, history.length - RECENT));

  const ROLE_LABELS = { system: 'System', user: 'User', assistant: 'Assistant', tool: 'Tool' } as const;
  const BUBBLE = {
    system: 'border border-dashed',
    user: 'ml-8 border border-primary/20 bg-primary/10',
    assistant: 'mr-8 border bg-muted/40',
    tool: 'mr-8 border',
  } as const;

  function plain(message: ConversationMessage): string {
    return message.parts
      .map((p) => {
        if (p.type === 'other') return p.label;
        if (p.type === 'text' || p.type === 'reasoning') return p.text;
        return [p.name, p.body].filter(Boolean).join('\n');
      })
      .join('\n\n');
  }
</script>

{#snippet long(text: string, key: string, limit: number, mono: boolean, md: boolean = false)}
  {@const tooLong = text.length > limit}
  {@const cut = tooLong && !expanded[key]}
  {#if md}
    <Markdown source={cut ? `${text.slice(0, limit)}...` : text} class="text-[13px] leading-relaxed" />
  {:else}
    <div class="whitespace-pre-wrap [overflow-wrap:anywhere] {mono ? 'font-mono text-[11px]' : 'text-[13px] leading-relaxed'}">{cut ? `${text.slice(0, limit)}...` : text}</div>
  {/if}
  {#if tooLong}
    <button
      type="button"
      class="mt-1 rounded-sm text-xs text-primary-text hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      aria-expanded={!cut}
      onclick={() => (expanded[key] = cut)}
    >
      {cut ? `Show all ${text.length.toLocaleString('en-US')} characters` : 'Show less'}
    </button>
  {/if}
{/snippet}

{#snippet bubble(message: ConversationMessage, key: string)}
  <li class="group rounded-lg px-3 py-2 {BUBBLE[message.role]}" data-role={message.role}>
    <div class="flex h-6 items-center justify-between gap-2">
      <span class="text-[11px] font-medium text-muted-foreground">
        {message.roleLabel ?? ROLE_LABELS[message.role]}
        {#if message.finishReason}<span class="font-normal">&middot; {message.finishReason}</span>{/if}
      </span>
      <span class="opacity-0 focus-within:opacity-100 group-hover:opacity-100 max-md:opacity-100">
        <CopyButton value={plain(message)} ariaLabel="Copy message" tooltip="Copy message" />
      </span>
    </div>
    <div class="space-y-2">
      {#each message.parts as part, i (i)}
        {@const partKey = `${key}.${i}`}
        {#if part.type === 'text'}
          {@render long(part.text, partKey, message.role === 'system' ? LONG_SYSTEM : LONG_TEXT, false, message.role === 'user' || message.role === 'assistant')}
        {:else if part.type === 'reasoning'}
          <div class="border-l-2 pl-2 text-muted-foreground">
            <p class="text-[11px] font-medium">Reasoning</p>
            {@render long(part.text, partKey, LONG_TEXT, false)}
          </div>
        {:else if part.type === 'other'}
          <p class="text-muted-foreground">[{part.label}]</p>
        {:else}
          <div class="overflow-hidden rounded-md border bg-card">
            <p class="flex items-center gap-1.5 bg-muted/60 px-2 py-1 text-[11px]">
              <Wrench class="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
              <span class="text-muted-foreground">{part.type === 'tool_call' ? 'Calls' : 'Result'}</span>
              {#if part.name}<span class="break-all font-mono font-medium">{part.name}</span>{/if}
            </p>
            {#if part.body}
              <div class="border-t px-2 py-1.5">{@render long(part.body, partKey, LONG_TEXT, true)}</div>
            {/if}
          </div>
        {/if}
      {/each}
    </div>
  </li>
{/snippet}

<div class="space-y-3 px-3.5 py-3">
  {#if conversation.unreadable.length > 0}
    <p role="status" class="rounded-md border border-warning/40 px-2.5 py-2 text-muted-foreground">
      Some messages could not be read, probably because the SDK cut them at its attribute length limit. The raw value is
      in Details: <span class="break-all font-mono">{conversation.unreadable.join(', ')}</span>
    </p>
  {/if}
  <ol class="space-y-2" aria-label="Messages">
    {#each system as message, i (i)}
      {@render bubble(message, `s${i}`)}
    {/each}
    {#if hidden > 0}
      <li class="text-center">
        <Button variant="outline" size="sm" onclick={() => (showAll = true)}>
          Show {hidden.toLocaleString('en-US')} earlier {hidden === 1 ? 'message' : 'messages'}
        </Button>
      </li>
    {/if}
    {#each history.slice(hidden) as message, i (hidden + i)}
      {@render bubble(message, `i${hidden + i}`)}
    {/each}
    {#if conversation.output.length > 0 && conversation.input.length > 0}
      <li
        class="flex items-center gap-2 py-1 text-[11px] text-muted-foreground before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border"
      >
        Returned by this span
      </li>
    {/if}
    {#each conversation.output as message, i (i)}
      {@render bubble(message, `o${i}`)}
    {/each}
  </ol>
</div>
