<script lang="ts">
  import { onMount } from "svelte";
  import type { LogEntry } from "$lib/api/logs";
  import { resolveMetadataPath, formatMetadataCell, type LogSearchQuery } from "@logtide/shared";
  import { formatTimestamp, formatRelative, getDisplayZoneLabel } from "$lib/utils/datetime";
  import { displayPreferences, type DisplayPreferences } from "$lib/stores/display-preferences";
  import { isMobile, isNarrow, mediaQuery } from "$lib/stores/media-query";
  import SeverityBadge from "$lib/components/app/SeverityBadge.svelte";
  import Button from "$lib/components/ui/button/button.svelte";
  import Spinner from "$lib/components/Spinner.svelte";
  import { messageHighlights } from "./query-highlight";
  import { logHostname, rowKey } from "./log-fields";
  import { levelTone, levelLabel } from "$lib/utils/severity";
  import { BUILTIN_COLUMN_LABELS, type BuiltinColumn } from "./builtin-columns";
  import { fitColumns, CUSTOM_WIDTH_REM } from "./log-columns-fit";
  import {
    ROW_HEIGHT,
    centerScrollTop,
    computeWindow,
    isNearBottom,
    revealScrollTop,
  } from "./virtual-window";

  interface Props {
    logs: LogEntry[];
    projects: { id: string; name: string }[];
    /** Visible built-in columns, in display order. */
    columns: BuiltinColumn[];
    customColumns: string[];
    density: "comfortable" | "compact";
    selectedId: string | null;
    highlightQuery: LogSearchQuery | null;
    hasMore: boolean;
    loadingMore: boolean;
    /** Scroll this log to the middle of the list once it is present (permalinks). */
    centerOnId?: string | null;
    onSelect: (log: LogEntry) => void;
    onFilter: (key: "service" | "host" | "level", value: string) => void;
    onProjectFilter: (projectId: string) => void;
    onLoadMore: () => void;
    onScrollTopChange?: (atTop: boolean) => void;
  }

  let {
    logs,
    projects,
    columns,
    customColumns,
    density,
    selectedId,
    highlightQuery,
    hasMore,
    loadingMore,
    centerOnId = null,
    onSelect,
    onFilter,
    onProjectFilter,
    onLoadMore,
    onScrollTopChange,
  }: Props = $props();

  /** Below this window the table gives way to the phone rows. */
  const belowTable = mediaQuery("(max-width: 899.98px)");

  // A row is one truncated line, so the text beyond this is never visible.
  const MAX_MESSAGE_CHARS = 2000;
  const AT_TOP_PX = 8;
  // Phone rows are stacked: a meta line plus a message clamped to two lines.
  const MOBILE_ROW_HEIGHT = 92;
  // Below 360 px the service and project line may wrap to two lines.
  const NARROW_ROW_HEIGHT = 108;

  let scroller = $state<HTMLDivElement | null>(null);
  let header = $state<HTMLTableSectionElement | null>(null);
  let scrollTop = $state(0);
  let viewportHeight = $state(0);
  let viewportWidth = $state(0);
  let atTop = true;
  let centeredFor: string | null = null;

  const emptyHost = $derived(logs.length > 0 && logs.every((log) => !logHostname(log)));
  const fit = $derived(fitColumns(columns, customColumns.length, viewportWidth / 16, emptyHost));
  /** The table does not fit its box. */
  const tooNarrow = $derived(viewportWidth > 0 && viewportWidth / 16 < fit.minRem);
  // Phone rows below 900px, and where even the tightest table would not fit (the details panel
  // beside it). With columns of the person's own the table stays, and scrolls.
  const stacked = $derived($isMobile || (customColumns.length === 0 && ($belowTable || tooNarrow)));
  const rowHeight = $derived(stacked ? ($isNarrow ? NARROW_ROW_HEIGHT : MOBILE_ROW_HEIGHT) : ROW_HEIGHT[density]);
  const win = $derived(computeWindow({ scrollTop, viewportHeight, rowHeight, count: logs.length }));
  const keys = $derived(uniqueKeys(logs));
  const visible = $derived(logs.slice(win.start, win.end));
  const colCount = $derived(fit.columns.length + customColumns.length);
  const projectNames = $derived(new Map(projects.map((p) => [p.id, p.name])));
  // Reading the store re-renders the header when the zone preference changes.
  const zoneLabel = $derived.by(() => {
    $displayPreferences;
    return getDisplayZoneLabel();
  });

  /** Keys for the keyed list; a repeated id gets a suffix instead of breaking the list. */
  function uniqueKeys(list: LogEntry[]): string[] {
    const seen = new Map<string, number>();
    return list.map((log, i) => {
      const base = rowKey(log, i);
      const n = seen.get(base) ?? 0;
      seen.set(base, n + 1);
      return n === 0 ? base : `${base}#${n}`;
    });
  }

  // `_prefs` is passed from the template so the cell re-renders on a preference change.
  function timeText(time: string, _prefs: DisplayPreferences): string {
    return formatTimestamp(time, { precision: "ms", withDate: true });
  }

  /** Phones: time only for today, date and time for older rows. */
  function phoneTimeText(time: string, _prefs: DisplayPreferences): string {
    const today = formatTimestamp(new Date(), { dateOnly: true });
    const day = formatTimestamp(time, { dateOnly: true });
    return formatTimestamp(time, { precision: 'second', withDate: day !== today });
  }

  /** The narrowest table: the day of an older row above its time. */
  function timeLines(time: string, _prefs: DisplayPreferences): string[] {
    const day = formatTimestamp(time, { dateOnly: true });
    const clock = formatTimestamp(time, { precision: 'second', withDate: false });
    return day === formatTimestamp(new Date(), { dateOnly: true }) ? [clock] : [day, clock];
  }

  function relativeText(time: string, _prefs: DisplayPreferences): string {
    return formatRelative(time);
  }

  function messageText(message: unknown): string {
    const text = typeof message === "string" ? message : String(message ?? "");
    return text.length > MAX_MESSAGE_CHARS ? text.slice(0, MAX_MESSAGE_CHARS) : text;
  }

  function customCell(log: LogEntry, key: string): string | null {
    const value = resolveMetadataPath(log.metadata ?? null, key);
    return value === undefined || value === null ? null : formatMetadataCell(value);
  }

  function measure() {
    if (!scroller) return;
    // The sticky header sits inside the scroll container and covers the first pixels.
    viewportHeight = Math.max(0, scroller.clientHeight - (header?.offsetHeight ?? 0));
    viewportWidth = scroller.clientWidth;
  }

  function syncScroll() {
    if (!scroller) return;
    scrollTop = scroller.scrollTop;
    const nowAtTop = scrollTop < AT_TOP_PX;
    if (nowAtTop !== atTop) {
      atTop = nowAtTop;
      onScrollTopChange?.(nowAtTop);
    }
  }

  function handleScroll() {
    measure();
    syncScroll();
    if (!hasMore || loadingMore) return;
    if (
      isNearBottom({
        scrollTop,
        viewportHeight,
        contentHeight: logs.length * rowHeight,
        threshold: 10 * rowHeight,
      })
    ) {
      onLoadMore();
    }
  }

  function setScroll(top: number) {
    if (!scroller) return;
    scroller.scrollTop = top;
    syncScroll();
  }

  function indexOf(id: string): number {
    return logs.findIndex((log, i) => rowKey(log, i) === id);
  }

  /** Scroll the list back to the newest rows. */
  export function scrollToTop(): void {
    setScroll(0);
  }

  /** Scroll just enough to make the log with this id fully visible. */
  export function reveal(id: string): void {
    const index = indexOf(id);
    if (index < 0 || !scroller) return;
    measure();
    setScroll(revealScrollTop(index, rowHeight, viewportHeight, scroller.scrollTop));
  }

  /** The full names behind one "Source" cell. */
  function sourceText(log: LogEntry): string {
    return fit.merged
      .map((col) => {
        const value =
          col === "project" ? (projectNames.get(log.projectId) ?? "Unknown") : col === "host" ? logHostname(log) : log.service;
        return value ? `${BUILTIN_COLUMN_LABELS[col]}: ${value}` : "";
      })
      .filter(Boolean)
      .join("\n");
  }

  /** Under the service in a "Source" cell: the project, or the host when projects are not shown. */
  function sourceSecond(log: LogEntry): string {
    if (fit.merged.includes("project")) return projectNames.get(log.projectId) ?? "Unknown";
    return logHostname(log) ?? "";
  }

  /** The quiet line under the message, where there is no room for a "Source" column. */
  function underText(log: LogEntry): string {
    const parts = [fit.merged.includes("service") ? log.service : "", sourceSecond(log)];
    return parts.filter(Boolean).join(" · ");
  }

  /** A click on that line filters by the first thing it names. */
  function filterSource(log: LogEntry) {
    const host = logHostname(log);
    if (fit.merged.includes("service")) onFilter("service", log.service);
    else if (fit.merged.includes("project")) onProjectFilter(log.projectId);
    else if (host) onFilter("host", host);
  }

  function handleRowKeydown(event: KeyboardEvent, log: LogEntry) {
    if (event.key !== "Enter" || event.target !== event.currentTarget) return;
    event.preventDefault();
    // Keeps the page-level Enter shortcut from acting on the same key press.
    event.stopPropagation();
    onSelect(log);
  }

  function filterClick(event: MouseEvent, action: () => void) {
    event.stopPropagation();
    action();
  }

  $effect(() => {
    const id = centerOnId;
    if (!id || id === centeredFor || !scroller) return;
    const index = indexOf(id);
    if (index < 0) return;
    centeredFor = id;
    measure();
    setScroll(centerScrollTop(index, rowHeight, viewportHeight));
  });

  onMount(() => {
    measure();
    const onResize = () => measure();
    window.addEventListener("resize", onResize);
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined" && scroller) {
      observer = new ResizeObserver(onResize);
      observer.observe(scroller);
    }
    return () => {
      window.removeEventListener("resize", onResize);
      observer?.disconnect();
    };
  });
</script>

{#snippet message(log: LogEntry)}
  {#each messageHighlights(messageText(log.message), highlightQuery) as seg}
    {#if seg.match}<mark class="rounded-sm bg-warning/30 text-inherit">{seg.text}</mark
      >{:else}{seg.text}{/if}
  {/each}
{/snippet}

<!-- What a truncated cell stands for, on hover and on keyboard focus. -->
{#snippet fullName(text: string)}
  <span
    aria-hidden="true"
    class="pointer-events-none absolute left-2 top-full z-20 hidden w-max max-w-[20rem] whitespace-pre-line break-all rounded-md border bg-popover px-2 py-1 font-sans text-xs text-popover-foreground shadow-md peer-hover:block peer-focus-visible:block"
    >{text}</span
  >
{/snippet}

{#if !stacked && tooNarrow}
  <p class="pb-1 text-right text-xs text-muted-foreground" data-testid="scroll-hint">
    Scroll sideways to see all columns
  </p>
{/if}
<div class="overflow-hidden md:rounded-md md:border">
  <div
    bind:this={scroller}
    data-testid="log-results-scroll"
    class="overflow-auto"
    style="height: {$isMobile ? 'max(420px, calc(100dvh - 12rem))' : 'max(420px, calc(100dvh - 22rem))'};"
    onscroll={handleScroll}
  >
    {#if stacked}
      <div data-testid="log-results-list">
        {#if win.padTop > 0}
          <div aria-hidden="true" style="height: {win.padTop}px;"></div>
        {/if}
        {#each visible as log, j (keys[win.start + j])}
          {@const key = rowKey(log, win.start + j)}
          {@const selected = selectedId !== null && key === selectedId}
          {@const name = projectNames.get(log.projectId) ?? "Unknown"}
          <button
            type="button"
            data-log-row
            data-log-id={key}
            aria-current={selected ? "true" : undefined}
            class="block w-full overflow-hidden border-b px-3 py-2 text-left transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring {selected
              ? 'bg-accent'
              : ''}"
            style="height: {rowHeight}px;"
            onclick={() => onSelect(log)}
          >
            <span class="flex items-center justify-between gap-2 text-xs">
              <span class="min-w-0 truncate font-mono text-muted-foreground" title={relativeText(log.time, $displayPreferences)}
                >{phoneTimeText(log.time, $displayPreferences)}</span
              >
              <span class="shrink-0"><SeverityBadge kind="level" value={log.level} /></span>
            </span>
            <span class="mt-0.5 block text-[11px] {$isNarrow ? 'line-clamp-2 break-words' : 'truncate'} leading-4 text-muted-foreground"
              >{log.service} &middot; {name}</span
            >
            <span class="mt-0.5 line-clamp-2 break-words font-mono text-xs leading-4">
              {#each messageHighlights(messageText(log.message), highlightQuery) as seg}
                {#if seg.match}<mark class="rounded-sm bg-warning/30 text-inherit">{seg.text}</mark
                  >{:else}{seg.text}{/if}
              {/each}
            </span>
          </button>
        {/each}
        {#if win.padBottom > 0}
          <div aria-hidden="true" style="height: {win.padBottom}px;"></div>
        {/if}
        {#if loadingMore || hasMore}
          <div data-results-footer class="py-2 text-center">
            {#if loadingMore}
              <Spinner size="sm" class="text-muted-foreground" />
            {:else}
              <Button variant="outline" size="sm" onclick={onLoadMore}>Load more</Button>
            {/if}
          </div>
        {/if}
      </div>
    {:else}
    <table class="table-fixed w-full text-sm" style="min-width: {fit.minRem}rem;">
      <colgroup>
        {#each fit.columns as col (col)}
          <col style={col === "message" ? undefined : `width: ${fit.widths[col]}rem;`} />
        {/each}
        {#each customColumns as col (col)}
          <col style="width: {CUSTOM_WIDTH_REM}rem;" />
        {/each}
      </colgroup>
      <thead bind:this={header} class="sticky top-0 z-10 bg-muted">
        <tr class="h-9 border-b">
          {#each fit.columns as col (col)}
            <th scope="col" class="px-3 text-left align-middle text-xs font-medium text-muted-foreground truncate">
              {#if col === "level" && fit.levelDot}
                <span class="sr-only">{BUILTIN_COLUMN_LABELS[col]}</span>
              {:else}
                {col === "time" ? (fit.stackedTime ? zoneLabel : `Time (${zoneLabel})`) : col === "source" ? "Source" : BUILTIN_COLUMN_LABELS[col]}
              {/if}
            </th>
          {/each}
          {#each customColumns as col (col)}
            <th
              scope="col"
              class="px-3 text-left align-middle text-xs font-medium font-mono text-muted-foreground truncate"
              title={col}
            >
              {col}
            </th>
          {/each}
        </tr>
      </thead>
      <tbody>
        {#if win.padTop > 0}
          <tr aria-hidden="true" style="height: {win.padTop}px;">
            <td colspan={colCount} class="p-0"></td>
          </tr>
        {/if}
        {#each visible as log, j (keys[win.start + j])}
          {@const key = rowKey(log, win.start + j)}
          {@const selected = selectedId !== null && key === selectedId}
          {@const host = logHostname(log)}
          <tr
            data-log-row
            data-log-id={key}
            aria-selected={selected}
            tabindex="0"
            class="{density === 'compact' ? 'h-7' : 'h-9'} border-b cursor-pointer transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring {selected
              ? 'bg-accent'
              : ''}"
            onclick={() => onSelect(log)}
            onkeydown={(e) => handleRowKeydown(e, log)}
          >
            {#each fit.columns as col (col)}
              {#if col === "time"}
                <td class="px-3 py-0 align-middle truncate font-mono text-xs">
                  <span title={relativeText(log.time, $displayPreferences)}>
                    {#if fit.stackedTime}
                      {#each timeLines(log.time, $displayPreferences) as line}
                        <span class="block truncate leading-[13px]">{line}</span>
                      {/each}
                    {:else}
                      {fit.shortTime ? phoneTimeText(log.time, $displayPreferences) : timeText(log.time, $displayPreferences)}
                    {/if}
                  </span>
                </td>
              {:else if col === "project"}
                {@const name = projectNames.get(log.projectId) ?? "Unknown"}
                <td class="relative px-3 py-0 align-middle whitespace-nowrap">
                  <button
                    type="button"
                    class="peer max-w-full truncate rounded-md border border-input bg-background px-2 py-0.5 align-middle text-xs font-medium hover:bg-accent hover:text-accent-foreground"
                    aria-label="Filter by project {name}"
                    onclick={(e) => filterClick(e, () => onProjectFilter(log.projectId))}
                  >
                    {name}
                  </button>
                  {@render fullName(name)}
                </td>
              {:else if col === "service"}
                <td class="relative px-3 py-0 align-middle whitespace-nowrap">
                  <button
                    type="button"
                    class="peer max-w-full truncate text-left align-middle hover:underline underline-offset-2"
                    aria-label="Filter by service {log.service}"
                    onclick={(e) => filterClick(e, () => onFilter("service", log.service))}
                  >
                    {log.service}
                  </button>
                  {@render fullName(log.service)}
                </td>
              {:else if col === "source"}
                {@const second = sourceSecond(log)}
                <td class="relative px-3 py-0 align-middle whitespace-nowrap">
                  <button
                    type="button"
                    class="peer block w-full text-left leading-[13px] hover:underline underline-offset-2"
                    aria-label="Filter by service {log.service}. {sourceText(log)}"
                    onclick={(e) => filterClick(e, () => onFilter("service", log.service))}
                  >
                    <span class="block truncate text-xs leading-[13px]">{log.service}</span>
                    <span class="block truncate text-[11px] leading-[13px] text-muted-foreground" data-testid="source-second"
                      >{second}</span
                    >
                  </button>
                  {@render fullName(sourceText(log))}
                </td>
              {:else if col === "host"}
                <td class="relative px-3 py-0 align-middle whitespace-nowrap font-mono text-xs">
                  {#if host}
                    <button
                      type="button"
                      class="peer max-w-full truncate text-left align-middle text-muted-foreground hover:text-foreground hover:underline underline-offset-2"
                      aria-label="Filter by host {host}"
                      onclick={(e) => filterClick(e, () => onFilter("host", host))}
                    >
                      {host}
                    </button>
                    {@render fullName(host)}
                  {:else}
                    <span class="text-muted-foreground">-</span>
                  {/if}
                </td>
              {:else if col === "level"}
                <td class="px-3 py-0 align-middle truncate">
                  <button
                    type="button"
                    class="max-w-full hover:opacity-80 transition-opacity"
                    aria-label="Filter by level {log.level}"
                    title="Filter by level {log.level}"
                    onclick={(e) => filterClick(e, () => onFilter("level", log.level))}
                  >
                    {#if fit.levelDot}
                      <span class="block size-2 rounded-full {levelTone(log.level).dot}" data-testid="level-dot" aria-hidden="true"></span>
                      <span class="sr-only">{levelLabel(log.level)}</span>
                    {:else}
                      <SeverityBadge kind="level" value={log.level} />
                    {/if}
                  </button>
                </td>
              {:else if fit.under}
                <td class="px-3 py-0 align-middle">
                  <span class="block truncate leading-[14px]">{@render message(log)}</span>
                  <button
                    type="button"
                    class="block max-w-full truncate text-left text-[11px] leading-[12px] text-muted-foreground hover:underline underline-offset-2"
                    aria-label="Filter by {fit.merged.includes('service') ? `service ${log.service}` : underText(log)}. {sourceText(log)}"
                    title={sourceText(log)}
                    data-testid="source-under"
                    onclick={(e) => filterClick(e, () => filterSource(log))}
                  >
                    {underText(log)}
                  </button>
                </td>
              {:else}
                <td class="px-3 py-0 align-middle truncate">{@render message(log)}</td>
              {/if}
            {/each}
            {#each customColumns as col (col)}
              {@const cell = customCell(log, col)}
              <td class="px-3 py-0 align-middle truncate font-mono text-xs" title={cell ?? undefined}>
                {#if cell !== null}
                  {cell}
                {:else}
                  <span class="text-muted-foreground">-</span>
                {/if}
              </td>
            {/each}
          </tr>
        {/each}
        {#if win.padBottom > 0}
          <tr aria-hidden="true" style="height: {win.padBottom}px;">
            <td colspan={colCount} class="p-0"></td>
          </tr>
        {/if}
        {#if loadingMore || hasMore}
          <tr data-results-footer>
            <td colspan={colCount} class="py-2 text-center">
              {#if loadingMore}
                <Spinner size="sm" class="text-muted-foreground" />
              {:else}
                <Button variant="outline" size="sm" onclick={onLoadMore}>Load more</Button>
              {/if}
            </td>
          </tr>
        {/if}
      </tbody>
    </table>
    {/if}
  </div>
</div>
