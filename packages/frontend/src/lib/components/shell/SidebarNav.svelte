<script lang="ts">
  import { tick, untrack } from 'svelte';
  import {
    NAV_SECTIONS,
    ADMIN_NAV_ITEM,
    isInNavGroup,
    isNavGroupActive,
    isNavItemActive,
    type NavItem,
  } from '$lib/nav/nav-items';
  import { navIcon } from '$lib/nav/nav-icons';
  import { goto } from '$app/navigation';
  import { shortcutsStore } from '$lib/stores/shortcuts';
  import { traceViewOfPath, traceViewUrl } from '$lib/utils/trace-filters';
  import FeatureBadge from '$lib/components/FeatureBadge.svelte';
  import { Separator } from '$lib/components/ui/separator';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';

  interface Props {
    pathname: string;
    /** Query string of the page: some items are active on a query (Hardware tab). */
    search?: string;
    isAdmin: boolean;
    /** Called after a link is clicked (the drawer closes itself with it) */
    onNavigate?: () => void;
  }

  let { pathname, search = '', isAdmin, onNavigate }: Props = $props();

  const linkBase =
    'flex items-center gap-3 px-3 py-2 rounded-md text-sm font-medium transition-colors';
  const linkIdle = 'text-muted-foreground hover:bg-accent/50 hover:text-accent-foreground';
  const linkActive = 'bg-nav-active text-nav-active-foreground';

  // Between the views of the trace explorer the link keeps the filters and the range.
  function childHref(item: NavItem): string {
    if (!traceViewOfPath(pathname)) return item.href;
    // Conversations is not a view of the explorer and takes none of its filters.
    const target = traceViewOfPath(item.href);
    if (!target) return item.href;
    const url = traceViewUrl(new URL(pathname + search, 'http://local'), target);
    return url.pathname + url.search;
  }

  /** The keys of an entry. A group leads to its first page and shows the keys of that one. */
  const navKey = (item: NavItem) =>
    (item.shortcut ?? item.children?.find((c) => c.href === item.href)?.shortcut)?.toUpperCase();

  // Only for admins, so it is not among the shortcuts everybody has.
  $effect(() => {
    if (!isAdmin) return;
    const id = 'global:go-admin';
    shortcutsStore.register({
      id,
      combo: ADMIN_NAV_ITEM.shortcut!,
      label: `Go to ${ADMIN_NAV_ITEM.label}`,
      scope: 'global',
      category: 'navigation',
      action: () => void goto(ADMIN_NAV_ITEM.href),
    });
    return () => shortcutsStore.unregister(id);
  });

  function linkClass(item: NavItem): string {
    return `${linkBase} ${isNavItemActive(item, pathname, search) ? linkActive : linkIdle}`;
  }

  // A group is open inside its area and closed outside. The chevron overrides
  // that until the page enters or leaves the area again.
  const groups = NAV_SECTIONS.flatMap((s) => s.items).filter((i) => i.children);
  let overrides = $state<Record<string, boolean>>({});
  let lastArea: Record<string, boolean> = {};
  $effect(() => {
    const now = Object.fromEntries(groups.map((g) => [g.id, isInNavGroup(g, pathname)]));
    untrack(() => {
      const changed = groups.filter((g) => g.id in lastArea && lastArea[g.id] !== now[g.id]).map((g) => g.id);
      if (changed.length > 0) {
        const next = { ...overrides };
        for (const id of changed) delete next[id];
        overrides = next;
      }
      lastArea = now;
    });
  });
  function isOpen(group: NavItem): boolean {
    return overrides[group.id] ?? isInNavGroup(group, pathname);
  }
  function toggle(group: NavItem) {
    const open = !isOpen(group);
    overrides = { ...overrides, [group.id]: open };
    if (open) void tick().then(() => reveal(nav?.querySelector(`[data-nav-group="${group.id}"]`)));
  }

  // The menu can be longer than the screen. It scrolls by itself, and never the page (as scrollIntoView could).
  let nav = $state<HTMLElement | null>(null);
  const EDGE = 8;
  function reveal(el: Element | null | undefined) {
    if (!nav || !el) return;
    const box = nav.getBoundingClientRect();
    const at = el.getBoundingClientRect();
    const below = at.bottom + EDGE - box.bottom;
    const above = at.top - EDGE - box.top;
    // One that is too tall shows its start.
    if (above < 0) nav.scrollTop += above;
    else if (below > 0) nav.scrollTop += Math.min(below, above);
  }
  function revealCurrent() {
    const current = nav?.querySelector('[aria-current="page"]');
    reveal(current?.closest('[data-nav-group]'));
    reveal(current);
  }
  $effect(() => {
    void pathname;
    void tick().then(revealCurrent);
  });
  // Also when what is under the menu takes room from it.
  $effect(() => {
    if (!nav || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(revealCurrent);
    observer.observe(nav);
    return () => observer.disconnect();
  });
</script>

{#snippet navLink(item: NavItem)}
  {@const Icon = navIcon(item.id)}
  <a
    href={item.href}
    target={item.external ? '_blank' : undefined}
    rel={item.external ? 'noopener noreferrer' : undefined}
    data-nav-item={item.id}
    data-nav-key={navKey(item)}
    aria-current={isNavItemActive(item, pathname, search) ? 'page' : undefined}
    class={linkClass(item)}
    onclick={() => onNavigate?.()}
  >
    <span data-icon={item.id} class="inline-flex shrink-0" aria-hidden="true">
      <Icon class="w-4 h-4" />
    </span>
    <span class="flex-1">{item.label}</span>
    {#if item.badge}
      <FeatureBadge id={item.badge.id} type={item.badge.type} showUntil={item.badge.showUntil} />
    {/if}
  </a>
{/snippet}

{#snippet navGroup(group: NavItem)}
  {@const Icon = navIcon(group.id)}
  {@const open = isOpen(group)}
  {@const current = isNavGroupActive(group, pathname, search)}
  <div data-nav-group={group.id} class="space-y-1">
    <div class="relative">
      <a
        href={group.href}
        data-nav-item={group.id}
        data-nav-key={open ? undefined : navKey(group)}
        class="{linkBase} pr-9 {current ? 'text-foreground' : linkIdle}"
        onclick={() => onNavigate?.()}
      >
        <span data-icon={group.id} class="inline-flex shrink-0" aria-hidden="true">
          <Icon class="w-4 h-4" />
        </span>
        <span class="flex-1">{group.label}</span>
      </a>
      <button
        type="button"
        class="absolute right-1 top-1/2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:bg-accent/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        aria-expanded={open}
        aria-controls="nav-group-{group.id}"
        aria-label="{open ? 'Collapse' : 'Expand'} {group.label}"
        onclick={() => toggle(group)}
      >
        <ChevronRight class="h-4 w-4 transition-transform {open ? 'rotate-90' : ''}" />
      </button>
    </div>
    {#if open}
      <div id="nav-group-{group.id}" class="ml-5 space-y-0.5 border-l border-border pl-2">
        {#each group.children ?? [] as child (child.id)}
          {@const active = isNavItemActive(child, pathname, search)}
          <a
            href={childHref(child)}
            data-nav-item={child.id}
            data-nav-key={navKey(child)}
            aria-current={active ? 'page' : undefined}
            class="flex items-center rounded-md px-3 py-1.5 text-sm transition-colors {active ? `${linkActive} font-medium` : linkIdle}"
            onclick={() => onNavigate?.()}
          >
            {child.label}
          </a>
        {/each}
      </div>
    {/if}
  </div>
{/snippet}

<nav bind:this={nav} class="flex-1 p-4 space-y-1 overflow-y-auto" aria-label="Main">
  {#each NAV_SECTIONS as section, sectionIdx (section.id)}
    {#if sectionIdx > 0}
      <Separator class="my-2" />
    {/if}
    {#if section.label}
      <p class="px-3 py-1 text-xs font-semibold text-muted-foreground uppercase tracking-wider">
        {section.label}
      </p>
    {/if}
    {#each section.items as item (item.id)}
      {#if item.children}
        {@render navGroup(item)}
      {:else}
        {@render navLink(item)}
      {/if}
    {/each}

    {#if section.id === 'manage' && isAdmin}
      <Separator class="my-2" />
      {@render navLink(ADMIN_NAV_ITEM)}
    {/if}
  {/each}
</nav>
