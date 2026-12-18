<script lang="ts">
  import type { Snippet } from 'svelte';
  import Check from '@lucide/svelte/icons/check';
  import Copy from '@lucide/svelte/icons/copy';
  import Download from '@lucide/svelte/icons/download';
  import { Button } from '$lib/components/ui/button';
  import CopyButton from './CopyButton.svelte';
  import { jsonSegments, breakEscapedNewlines, jsonClass } from '$lib/components/search/json-highlight';
  import { copyToClipboard } from '$lib/utils/clipboard';

  interface Props {
    /** A record as the API returned it. */
    value: unknown;
    /** Shown when the value cannot be written as JSON. */
    fallback?: string;
    /** Without the extension. */
    filename: string;
    /** Accessible name of the text, e.g. "Log as JSON". */
    label: string;
    /** More controls between the toolbar and the text. */
    children?: Snippet;
  }

  let { value, fallback = '', filename, label, children }: Props = $props();

  const WRAP_KEY = 'logtide:log-details-json-wrap';

  function readWrap(): boolean {
    try {
      return localStorage.getItem(WRAP_KEY) !== '0';
    } catch {
      return true;
    }
  }

  let wrap = $state(readWrap());
  let oneLineCopied = $state(false);

  function setWrap(next: boolean) {
    wrap = next;
    try {
      localStorage.setItem(WRAP_KEY, next ? '1' : '0');
    } catch {
      // blocked or full storage: the in-memory choice still applies
    }
  }

  function text(indent?: number): string {
    try {
      return JSON.stringify(value, null, indent);
    } catch {
      return fallback;
    }
  }

  const json = $derived(text(2));
  const segments = $derived(jsonSegments(json).map(breakEscapedNewlines));

  $effect(() => {
    void value;
    oneLineCopied = false;
  });

  $effect(() => {
    if (!oneLineCopied) return;
    const timer = setTimeout(() => (oneLineCopied = false), 2000);
    return () => clearTimeout(timer);
  });

  async function copyOneLine() {
    if (await copyToClipboard(text())) oneLineCopied = true;
  }

  function downloadJson() {
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${filename}.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }
</script>

<div class="flex min-h-0 flex-1 flex-col gap-2 p-3" data-testid="json-view">
  <div class="flex flex-col items-start gap-1 sm:flex-row sm:flex-wrap sm:items-center">
    <CopyButton value={json} label="Copy JSON" />
    <Button variant="ghost" size="sm" class="justify-start" onclick={copyOneLine} aria-label={oneLineCopied ? 'Copied' : 'Copy as one line'}>
      {#if oneLineCopied}<Check />{:else}<Copy />{/if}
      {oneLineCopied ? 'Copied' : 'Copy as one line'}
    </Button>
    <Button variant="ghost" size="sm" class="justify-start" onclick={downloadJson} aria-label="Download as .json">
      <Download />
      Download .json
    </Button>
    <label class="flex cursor-pointer items-center gap-2 px-2 text-sm sm:ml-auto">
      <input type="checkbox" class="size-4 accent-primary" checked={wrap} onchange={(e) => setWrap(e.currentTarget.checked)} />
      Wrap lines
    </label>
  </div>
  {@render children?.()}
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <pre
    tabindex="0"
    aria-label={label}
    class="min-h-0 flex-1 overflow-auto rounded-md bg-muted/40 p-2 font-mono text-xs leading-relaxed focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring {wrap ? 'whitespace-pre-wrap break-all' : 'whitespace-pre'}">{#each segments as seg, i (i)}<span class={jsonClass[seg.kind]}>{seg.text}</span>{/each}</pre>
</div>
