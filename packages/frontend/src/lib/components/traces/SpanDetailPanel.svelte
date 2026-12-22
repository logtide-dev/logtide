<script lang="ts">
  import X from '@lucide/svelte/icons/x';
  import CopyButton from '$lib/components/app/CopyButton.svelte';
  import JsonView from '$lib/components/app/JsonView.svelte';
  import KeyValueTable from '$lib/components/app/KeyValueTable.svelte';
  import SeverityBadge from '$lib/components/app/SeverityBadge.svelte';
  import Timestamp from '$lib/components/app/Timestamp.svelte';
  import { Button } from '$lib/components/ui/button';
  import * as Tabs from '$lib/components/ui/tabs';
  import { tracesAPI, type Cost, type SpanRecord, type TraceRecord, type TraceErrorGroup } from '$lib/api/traces';
  import CostValue from './CostValue.svelte';
  import { extractExceptions, matchErrorGroup } from '$lib/utils/span-events';
  import { errorGroupUrl, spanLogsUrl, traceLogsUrl } from '$lib/utils/trace-links';
  import { isTypingTarget } from '$lib/utils/keyboard';
  import { toastStore } from '$lib/stores/toast';
  import { NEUTRAL_TONE } from '$lib/utils/severity';
  import SpanBadge from './SpanBadge.svelte';
  import SpanConversation from './SpanConversation.svelte';
  import SpanExceptions from './SpanExceptions.svelte';
  import SpanLogsTab from './SpanLogsTab.svelte';
  import SpanLinksTab from './SpanLinksTab.svelte';
  import { spanConversation } from '@logtide/shared';
  import { createSpanRanks } from './span-rank.svelte';
  import { genAiSummary, spanBadges } from './span-semantics';
  import type { TraceViewState } from './trace-view-state.svelte';
  import { formatDuration } from './format';
  import { describeSkew } from '$lib/utils/clock-skew';

  interface Props {
    state: TraceViewState;
    span: SpanRecord;
    trace: TraceRecord;
    projectId: string;
    errorGroups: TraceErrorGroup[];
    onClose: () => void;
    /** The attribute filter and exclude controls are hidden without it. */
    onFilterTraces?: (path: string, value: unknown, negate: boolean) => void;
    /** Shared per trace by the page so reopening a span does not refetch. Own helper when omitted. */
    ranks?: ReturnType<typeof createSpanRanks>;
    /** `sheet` is the phone dialog: no side border, the dialog scrolls. */
    dock?: 'right' | 'bottom' | 'sheet';
  }

  let { state: tv, span, trace, projectId, errorGroups, onClose, onFilterTraces, ranks, dock = 'right' }: Props = $props();

  const ownRanks = createSpanRanks(
    () => projectId,
    () => trace.start_time,
  );
  const rankHelper = $derived(ranks ?? ownRanks);

  const conversation = $derived(spanConversation(span));
  const messageCount = $derived(conversation ? conversation.input.length + conversation.output.length : 0);

  // The tab the user picked stays across spans; until then a chat opens on its messages.
  let pickedTab = $state<string | null>(null);
  const activeTab = $derived(
    pickedTab && (pickedTab !== 'conversation' || conversation) ? pickedTab : conversation ? 'conversation' : 'details',
  );

  const exceptions = $derived(extractExceptions(span));
  const group = $derived(matchErrorGroup(span, errorGroups));
  const events = $derived(Array.isArray(span.events) ? span.events : []);
  const otherEvents = $derived(events.filter((e) => e && e.name !== 'exception'));
  const linkCount = $derived(Array.isArray(span.links) ? span.links.length : 0);
  const attributes = $derived((span.attributes ?? {}) as Record<string, unknown>);
  const resourceAttributes = $derived((span.resource_attributes ?? {}) as Record<string, unknown>);
  const badges = $derived(spanBadges(span));
  const genAi = $derived(genAiSummary(span.attributes));

  /** The operations whose tokens are billed. */
  const BILLED = ['chat', 'text_completion', 'generate_content', 'embeddings'];
  const billed = $derived(BILLED.includes(String(attributes['gen_ai.operation.name'])));
  // One read covers every model call of the trace in the project of the span.
  const costKey = $derived(billed ? `${span.project_id ?? projectId}\n${span.trace_id}` : null);
  let costs = $state.raw<{ key: string; bySpan: Record<string, Cost> } | null>(null);
  $effect(() => {
    const key = costKey;
    if (!key) return;
    const [project, traceId] = key.split('\n');
    let current = true;
    tracesAPI
      .getSpanCosts(project, traceId)
      .then((bySpan) => {
        if (current) costs = { key, bySpan };
      })
      // The panel is whole without a cost.
      .catch(() => {});
    return () => {
      current = false;
    };
  });
  const cost = $derived(costs && costs.key === costKey ? (costs.bySpan[span.span_id] ?? null) : null);

  const timing = $derived(tv.timings.get(span.span_id));
  const duration = $derived(timing?.duration ?? span.duration_ms);
  const selfTime = $derived(timing?.self ?? duration);
  const percent = $derived(tv.traceDuration > 0 ? (duration / tv.traceDuration) * 100 : 0);
  const rank = $derived(rankHelper.rankFor(span.service_name, span.operation_name, duration));

  let panel = $state<HTMLElement | null>(null);

  /** An open popup (select list, menu, dialog) that owns the focus; the panel's own mobile dialog does not count. */
  function popupOpen(): boolean {
    const popup = document.activeElement?.closest('[role="dialog"], [role="listbox"], [role="menu"]');
    return popup !== null && popup !== undefined && !(panel && popup.contains(panel));
  }

  function onKeydown(e: KeyboardEvent) {
    if (e.key !== 'Escape') return;
    // Capture phase on window: no popup handler ran yet, so the open popup itself is the check.
    if (popupOpen()) return;
    if (e.target instanceof HTMLElement && isTypingTarget(e)) return;
    onClose();
  }

  function eventData(event: Record<string, unknown>): Record<string, unknown> {
    const { name: _name, time: _time, ...rest } = event;
    return rest;
  }

  /** "+12ms from span start" for an event time, or null when it cannot be placed. */
  function offsetLabel(time: unknown): string | null {
    if (typeof time !== 'string' || !time) return null;
    const at = Date.parse(time);
    const from = Date.parse(span.start_time);
    if (!Number.isFinite(at) || !Number.isFinite(from)) return null;
    return `+${formatDuration(Math.max(0, at - from))} from span start`;
  }

  function pin(key: string) {
    if (!tv.togglePin(key)) toastStore.warning('You can pin up to 3 attributes');
  }

  function goToSpan(id: string) {
    tv.reveal(id);
    tv.select(id);
  }

  const tabTrigger =
    'gap-1.5 rounded-none px-0 py-2 text-xs data-[state=active]:bg-transparent data-[state=active]:shadow-[inset_0_-2px_0_hsl(var(--primary))]';
  const sec = 'px-3.5 pb-1 pt-3 text-xs font-semibold text-foreground';
</script>

<!-- Capture phase: the global Escape shortcut calls preventDefault on every Escape in the bubble phase, so a bubble listener could never tell a handled Escape from a plain one. -->
<svelte:window onkeydowncapture={onKeydown} />

{#snippet count(n: number)}
  {#if n > 0}
    <span class="rounded-full border border-border px-1.5 text-[10px] font-normal text-muted-foreground">{n.toLocaleString('en-US')}</span>
  {/if}
{/snippet}

<aside
  bind:this={panel}
  class="flex h-full min-h-0 flex-col bg-card text-xs {dock === 'right' ? 'border-t border-border lg:border-l lg:border-t-0' : dock === 'bottom' ? 'border-t border-border' : ''}"
  aria-label="Span details"
>
  <div class="border-b border-border px-3.5 py-3">
    <div class="flex items-start justify-between gap-2">
      <div class="min-w-0">
        <div class="flex flex-wrap items-center gap-1.5">
          {#each badges as badge, i (i)}
            <SpanBadge {badge} />
          {/each}
          <h2 class="break-all text-[13px] font-semibold">{span.operation_name}</h2>
          {#if span.status_code === 'ERROR'}
            <SeverityBadge kind="state" value="failed" />
          {:else if span.status_code === 'OK'}
            <SeverityBadge kind="state" value="ok" />
          {:else}
            <span class="rounded-full border px-2 py-0.5 font-medium {NEUTRAL_TONE.badge}">Unset</span>
          {/if}
        </div>
        <p class="mt-0.5 text-muted-foreground">
          {span.service_name} · {(span.kind ?? 'unspecified').toLowerCase()} span
        </p>
      </div>
      <div class="flex shrink-0 items-center">
        <CopyButton value={span.span_id} ariaLabel="Copy span id" tooltip="Copy span id" />
        <Button variant="ghost" size="icon" class="size-8" aria-label="Close span panel" onclick={onClose}>
          <X class="size-4" aria-hidden="true" />
        </Button>
      </div>
    </div>
    <div class="mt-2.5 grid grid-cols-4 gap-2 font-mono max-md:grid-cols-2">
      <div data-testid="fact-duration">
        <span class="block text-xs text-muted-foreground">Duration</span>
        <b class="text-xs font-semibold">{formatDuration(duration)}</b>
      </div>
      <div data-testid="fact-self">
        <span class="block text-xs text-muted-foreground">Self time</span>
        <b class="text-xs font-semibold">{formatDuration(selfTime)}</b>
      </div>
      <div data-testid="fact-percent">
        <span class="block text-xs text-muted-foreground">% of trace</span>
        <b class="text-xs font-semibold">{percent.toFixed(1)}%</b>
      </div>
      {#if cost}
        <div data-testid="fact-cost" class="col-span-2">
          <span class="block text-xs text-muted-foreground">Cost</span>
          <b class="text-xs font-semibold"><CostValue {cost} explain /></b>
        </div>
      {/if}
      {#if rank}
        <div data-testid="fact-rank" class="col-span-2">
          <span class="block text-xs text-muted-foreground">vs same operation</span>
          <b class="text-xs font-semibold {rank.slow ? 'text-warning-text' : ''}">{rank.text}</b>
        </div>
      {/if}
    </div>
  </div>

  <Tabs.Root bind:value={() => activeTab, (tab) => (pickedTab = tab)} class="flex min-h-0 flex-1 flex-col">
    <Tabs.List class="h-auto w-full shrink-0 justify-start gap-3.5 rounded-none border-b border-border bg-transparent p-0 px-3.5">
      {#if conversation}
        <Tabs.Trigger value="conversation" class={tabTrigger}>Conversation {@render count(messageCount)}</Tabs.Trigger>
      {/if}
      <Tabs.Trigger value="details" class={tabTrigger}>Details</Tabs.Trigger>
      <Tabs.Trigger value="events" class={tabTrigger}>Events {@render count(events.length)}</Tabs.Trigger>
      <Tabs.Trigger value="links" class={tabTrigger}>Links {@render count(linkCount)}</Tabs.Trigger>
      <Tabs.Trigger value="logs" class={tabTrigger}>Logs</Tabs.Trigger>
      <Tabs.Trigger value="json" class={tabTrigger}>Raw</Tabs.Trigger>
    </Tabs.List>

    <div class="min-h-0 flex-1 overflow-y-auto pb-2">
      {#if conversation}
        <Tabs.Content value="conversation" class="mt-0">
          {#key span.span_id}<SpanConversation {conversation} />{/key}
        </Tabs.Content>
      {/if}

      <Tabs.Content value="details" class="mt-0">
        {#if exceptions.length > 0}
          <div
            data-testid="exception-callout"
            class="mx-3.5 mb-1 mt-2 rounded-md border border-destructive/40 bg-destructive/[0.08] px-2.5 py-2"
          >
            {#each exceptions as ex, i (i)}
              <div class={i > 0 ? 'mt-2' : ''}>
                <b class="break-all text-destructive-text">{ex.type ?? 'Exception'}</b>
                {#if ex.message}
                  <div class="mt-0.5 break-words font-mono text-[11px]">{ex.message}</div>
                {/if}
              </div>
            {/each}
            {#if group}
              <div class="mt-1.5 flex flex-wrap items-center gap-2 text-muted-foreground">
                <a
                  class="font-medium text-primary-text underline-offset-2 hover:underline"
                  href={errorGroupUrl(group.errorGroupId, group.projectId || projectId)}
                >
                  Open error group
                </a>
                <SeverityBadge kind="state" value={group.status} />
              </div>
            {/if}
          </div>
        {/if}

        <section aria-label="Span attributes">
          <h3 class={sec}>Span attributes</h3>
          {#if Object.keys(attributes).length > 0}
            <div class="px-3.5">
              <KeyValueTable compact data={attributes} onFilter={onFilterTraces} onPin={pin} pinned={tv.pinned} />
            </div>
          {:else}
            <p class="px-3.5 text-sm text-muted-foreground">No attributes recorded</p>
          {/if}
        </section>

        <section aria-label="Resource">
          <h3 class={sec}>Resource</h3>
          {#if Object.keys(resourceAttributes).length > 0}
            <div class="px-3.5">
              <KeyValueTable compact data={resourceAttributes} onFilter={onFilterTraces} onPin={pin} pinned={tv.pinned} />
            </div>
          {:else}
            <p class="px-3.5 text-sm text-muted-foreground">No resource attributes recorded</p>
          {/if}
        </section>

        {#if span.scope_name}
          <section aria-label="Instrumentation scope">
            <h3 class={sec}>Instrumentation scope</h3>
            <dl class="grid grid-cols-[8.75rem_1fr] gap-x-2 gap-y-1 px-3.5 font-mono">
              <dt class="text-muted-foreground">scope.name</dt>
              <dd class="break-all">{span.scope_name}</dd>
              {#if span.scope_version}
                <dt class="text-muted-foreground">scope.version</dt>
                <dd class="break-all">{span.scope_version}</dd>
              {/if}
            </dl>
          </section>
        {/if}

        {#if genAi && genAi.rows.length > 0}
          <section aria-label="Gen AI">
            <h3 class={sec}>Gen AI</h3>
            <dl class="grid grid-cols-[8.75rem_1fr] gap-x-2 gap-y-1 px-3.5 font-mono">
              {#each genAi.rows as row (row.label)}
                <dt class="text-muted-foreground">{row.label}</dt>
                <dd class="break-all">{row.value}</dd>
              {/each}
            </dl>
          </section>
        {/if}

        <section aria-label="Identifiers">
          <h3 class={sec}>Identifiers</h3>
          <dl class="grid grid-cols-[8.75rem_1fr] gap-x-2 gap-y-1 px-3.5 font-mono">
            <dt class="text-muted-foreground">trace id</dt>
            <dd class="break-all">{span.trace_id}</dd>
            <dt class="text-muted-foreground">span id</dt>
            <dd class="break-all">{span.span_id}</dd>
            {#if span.parent_span_id}
              <dt class="text-muted-foreground">parent span id</dt>
              <dd class="break-all">{span.parent_span_id}</dd>
            {/if}
            <dt class="text-muted-foreground">start</dt>
            <dd><Timestamp value={span.clock_skew?.raw_start_time ?? span.start_time} precision="ms" /></dd>
            <dt class="text-muted-foreground">end</dt>
            <dd><Timestamp value={span.clock_skew?.raw_end_time ?? span.end_time} precision="ms" /></dd>
            {#if span.clock_skew}
              <dt class="text-muted-foreground">clock skew</dt>
              <dd data-testid="span-skew" class="font-sans text-warning-text">adjusted, shown {describeSkew(span.clock_skew.delta_ms)} to fit its parent (raw times above)</dd>
            {/if}
            {#if span.status_message}
              <dt class="text-muted-foreground">status message</dt>
              <dd class="break-words">{span.status_message}</dd>
            {/if}
          </dl>
        </section>

        <div class="mt-3 flex flex-wrap items-center gap-2 px-3.5 max-md:[&>a]:h-11 max-md:[&>a]:w-full">
          <Button variant="outline" size="sm" href={spanLogsUrl(span, trace, projectId)}>View span logs</Button>
          <Button variant="outline" size="sm" href={traceLogsUrl(trace, projectId)}>View trace logs</Button>
        </div>
        <p class="mt-3 px-3.5 text-[11px] text-muted-foreground">
          Hover a value to filter the list by it, exclude it, or pin it as a column in the waterfall.
        </p>
      </Tabs.Content>

      <Tabs.Content value="events" class="mt-0 space-y-3 px-3.5 py-2">
        {#if exceptions.length === 0 && otherEvents.length === 0}
          <p class="text-sm text-muted-foreground">No events recorded</p>
        {/if}
        {#each exceptions as ex, i (i)}
          <div class="space-y-1">
            {#if offsetLabel(ex.time)}
              <p class="text-[11px] text-muted-foreground">{offsetLabel(ex.time)}</p>
            {/if}
            <SpanExceptions exceptions={[ex]} />
          </div>
        {/each}
        {#each otherEvents as event, i (i)}
          <section class="rounded-md border border-border p-3" aria-label="Event {String(event.name ?? i)}">
            <div class="mb-1 flex items-baseline justify-between gap-2">
              <h4 class="break-all text-sm font-medium">{String(event.name ?? 'event')}</h4>
              {#if typeof event.time === 'string' && event.time}
                <span class="text-xs text-muted-foreground"><Timestamp value={event.time} precision="ms" /></span>
              {/if}
            </div>
            {#if offsetLabel(event.time)}
              <p class="mb-1 text-[11px] text-muted-foreground">{offsetLabel(event.time)}</p>
            {/if}
            <KeyValueTable
              compact
              data={(event.attributes && typeof event.attributes === 'object'
                ? event.attributes
                : eventData(event)) as Record<string, unknown>}
            />
          </section>
        {/each}
      </Tabs.Content>

      <Tabs.Content value="links" class="mt-0">
        <SpanLinksTab
          links={span.links}
          currentTraceId={trace.trace_id}
          {projectId}
          onSelectSpan={goToSpan}
          isKnown={(id) => tv.timings.has(id)}
        />
      </Tabs.Content>

      <Tabs.Content value="json" class="mt-0 h-full data-[state=active]:flex">
        {#if activeTab === 'json'}
          <JsonView value={span} filename="span-{span.span_id}" label="Span as JSON" />
        {/if}
      </Tabs.Content>

      <Tabs.Content value="logs" class="mt-0 px-3.5 py-2">
        {#if activeTab === 'logs'}
          <SpanLogsTab {projectId} {span} {trace} />
        {/if}
      </Tabs.Content>
    </div>
  </Tabs.Root>
</aside>
