<!-- The search of a filter bar whose value lives in the address: tells the page once typing pauses. -->
<script lang="ts">
  import ListSearch from '$lib/components/app/ListSearch.svelte';

  interface Props {
    label: string;
    placeholder?: string;
    maxlength?: number;
    value: string;
    onChange: (value: string) => void;
  }

  let { label, placeholder, maxlength, value, onChange }: Props = $props();

  const DEBOUNCE_MS = 300;

  let text = $state('');
  let sent = '';
  let timer: ReturnType<typeof setTimeout> | undefined;

  // Follows changes from outside (Clear, the back button), not the echo of its own.
  $effect(() => {
    if (value === sent) return;
    clearTimeout(timer);
    text = value;
    sent = value;
  });
  $effect(() => () => clearTimeout(timer));

  function send() {
    clearTimeout(timer);
    const next = text.trim();
    if (next === sent) return;
    sent = next;
    onChange(next);
  }

  function onInput(next: string) {
    text = next;
    clearTimeout(timer);
    timer = setTimeout(send, DEBOUNCE_MS);
  }
</script>

<ListSearch
  {label}
  {placeholder}
  {maxlength}
  bind:value={() => text, onInput}
  onkeydown={(e: KeyboardEvent) => e.key === 'Enter' && send()}
/>
