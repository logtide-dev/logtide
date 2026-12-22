<script lang="ts">
  import * as Popover from "$lib/components/ui/popover";
  import Button from "$lib/components/ui/button/button.svelte";
  import CircleHelp from "@lucide/svelte/icons/circle-help";

  interface Props {
    disabled?: boolean;
    class?: string;
    /** Examples and notes of the page; the log query syntax when missing. */
    rows?: { example: string; meaning: string }[];
    intro?: string;
    note?: string;
  }

  const ROWS: { example: string; meaning: string }[] = [
    { example: "timeout", meaning: "Message contains the word" },
    { example: '"connection refused"', meaning: "Message contains the exact phrase" },
    { example: "-word", meaning: "Message does not contain the word" },
    { example: '-"phrase"', meaning: "Message does not contain the phrase" },
    { example: "timeout OR refused", meaning: "Message contains either word" },
    { example: "service:api", meaning: "Field equals the value" },
    { example: "-service:api", meaning: "Field is not the value" },
    { example: "level:(error OR critical)", meaning: "Field is one of the values" },
    { example: "user.id:*", meaning: "Field exists" },
    { example: "-user.id:*", meaning: "Field does not exist" },
    { example: "path:*admin*", meaning: "Field contains the text" },
    { example: "http.status:>=500", meaning: "Field is a number, at least 500 (also >, <, <=)" },
    { example: "latency:>=100 latency:<500", meaning: "Two comparisons make a range" },
    { example: "(service:api) OR (level:error)", meaning: "Either group matches" },
    { example: "-(service:api path:/health)", meaning: "Exclude the whole group" },
    { example: '~("user [0-9]+")', meaning: "Message matches the regex" },
    { example: 'path:~i("^/api/")', meaning: "Field matches the regex, ignoring case" },
  ];

  let {
    disabled = false,
    class: className = '',
    rows = ROWS,
    intro = 'Clauses separated by spaces must all match. OR binds tighter: a OR b c means (a OR b) c.',
    note = 'Built-in keys: level, service, host, trace, session, span. Any other key is a metadata key; dot paths reach nested values. Comparisons read plain numbers, without units.',
  }: Props = $props();
</script>

<Popover.Root>
  <Popover.Trigger>
    {#snippet child({ props })}
      <Button
        {...props}
        variant="ghost"
        size="icon"
        class="h-9 w-9 shrink-0 {className}"
        aria-label="Query syntax help"
        title="Query syntax help"
        {disabled}
      >
        <CircleHelp class="w-4 h-4" />
      </Button>
    {/snippet}
  </Popover.Trigger>
  <Popover.Content class="max-h-[70dvh] w-[440px] max-w-[calc(100vw-1.5rem)] overflow-y-auto p-3" align="end">
    <div class="space-y-3 text-sm">
      <div>
        <p class="font-medium">Query syntax</p>
        <p class="text-xs text-muted-foreground">{intro}</p>
      </div>
      <dl class="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5">
        {#each rows as row (row.example)}
          <dt><code class="rounded bg-muted px-1.5 py-0.5 font-mono text-xs">{row.example}</code></dt>
          <dd class="text-xs text-muted-foreground self-center">{row.meaning}</dd>
        {/each}
      </dl>
      <p class="text-xs text-muted-foreground">
        {note}
      </p>
    </div>
  </Popover.Content>
</Popover.Root>
