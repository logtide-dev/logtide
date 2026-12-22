/**
 * The one navigation definition. Sidebar, mobile drawer, command palette and the
 * `g` shortcut registration all read this module, so they cannot drift apart.
 * Plain data plus two pure helpers: no Svelte imports, so stores can import it.
 */

/** A page behind a tab: not in the sidebar, but the command palette finds it and its entry is active on it. */
export interface NavPage {
  id: string;
  /** Text of the tab. */
  label: string;
  /** Name for the command palette, where the tab bar is not there to explain it. */
  paletteLabel: string;
  href: string;
  /** Pages that belong to the tab under another path. */
  also?: string[];
  keywords?: string[];
}

export interface NavItem {
  id: string;
  label: string;
  /** Unambiguous name for the command palette when the sidebar label relies on its section (e.g. Overview) */
  paletteLabel?: string;
  href: string;
  /** Full key sequence, e.g. 'g l' */
  shortcut?: string;
  external?: boolean;
  /** Active only when the pathname equals href */
  exact?: boolean;
  /**
   * Section path that marks the item active when it differs from href. Settings
   * links straight to a page (a client route) but owns the whole section.
   */
  activePath?: string;
  /**
   * Also active on pages under `pathPrefix` whose query has `param=value`. It
   * claims the page: the item that owns the path is not active there.
   */
  activeQuery?: { pathPrefix: string; param: string; value: string };
  /** With `exact`: also active on pages under these prefixes. */
  activePrefixes?: string[];
  /**
   * A group: the sidebar shows the children under it, open inside the group's
   * area (its href and the pages below it) and closed elsewhere. The group row
   * itself is never the active item; flatNavItems lists the children instead.
   */
  children?: NavItem[];
  /** Pages the entry holds as tabs, itself first. The entry is active on all of them. */
  pages?: NavPage[];
  adminOnly?: boolean;
  badge?: {
    id: string;
    type: 'new' | 'updated' | 'beta';
    showUntil?: string;
  };
}

export interface NavSection {
  id: string;
  label?: string;
  items: NavItem[];
}

/** A view of the trace explorer. The sidebar keeps the filters when it goes from one to another. */
function traceView(tab: 'operations' | 'map' | 'analyze', path: string, label: string, paletteLabel: string, shortcut: string): NavItem {
  return {
    id: `traces-${tab}`,
    label,
    paletteLabel,
    shortcut,
    href: `/dashboard/traces/${path}`,
    exact: true,
  };
}

export const NAV_SECTIONS: NavSection[] = [
  {
    id: 'home',
    items: [{ id: 'dashboards', label: 'Dashboards', href: '/dashboard', shortcut: 'g d', exact: true }],
  },
  {
    id: 'explore',
    label: 'Explore',
    items: [
      { id: 'logs', label: 'Logs', href: '/dashboard/logs', shortcut: 'g l' },
      {
        id: 'traces',
        label: 'Traces',
        href: '/dashboard/traces',
        children: [
          { id: 'traces-list', label: 'Trace list', paletteLabel: 'Traces', href: '/dashboard/traces', shortcut: 'g t' },
          traceView('operations', 'operations', 'Operations', 'Trace operations', 'g o'),
          traceView('map', 'service-map', 'Service map', 'Service map', 'g v'),
          traceView('analyze', 'analyze', 'Analyze', 'Analyze spans', 'g y'),
          { id: 'traces-conversations', label: 'Conversations', paletteLabel: 'AI conversations', href: '/dashboard/traces/conversations', shortcut: 'g b' },
        ],
      },
      {
        id: 'metrics',
        label: 'Metrics',
        href: '/dashboard/metrics',
        children: [
          {
            id: 'metrics-sources',
            label: 'Hosts & services',
            paletteLabel: 'Metrics: hosts and services',
            href: '/dashboard/metrics',
            shortcut: 'g m',
            exact: true,
            activePrefixes: ['/dashboard/metrics/hosts/', '/dashboard/metrics/services/'],
          },
          { id: 'metrics-explore', label: 'Explore', paletteLabel: 'Metrics explorer', href: '/dashboard/metrics/explore', shortcut: 'g q' },
          { id: 'metrics-catalog', label: 'Catalog', paletteLabel: 'Metric catalog', href: '/dashboard/metrics/catalog', shortcut: 'g c' },
        ],
      },
      { id: 'errors', label: 'Errors', href: '/dashboard/errors', shortcut: 'g e' },
      { id: 'sessions', label: 'Sessions', href: '/dashboard/sessions', shortcut: 'g s' },
      { id: 'web-vitals', label: 'Web vitals', href: '/dashboard/web-vitals', shortcut: 'g w' },
    ],
  },
  {
    id: 'monitor',
    label: 'Monitor',
    items: [
      { id: 'incidents', label: 'Incidents', href: '/dashboard/incidents', shortcut: 'g i' },
      { id: 'alerts', label: 'Alerts', href: '/dashboard/alerts', shortcut: 'g a' },
      { id: 'uptime', label: 'Uptime', href: '/dashboard/uptime', shortcut: 'g u' },
      {
        id: 'hardware',
        label: 'Hardware',
        href: '/dashboard/hardware',
        shortcut: 'g h',
        // A host's detail is the Hardware tab of its page in Metrics.
        activeQuery: { pathPrefix: '/dashboard/metrics/hosts/', param: 'tab', value: 'hardware' },
      },
    ],
  },
  {
    id: 'security',
    label: 'Security',
    items: [
      {
        id: 'security-overview',
        label: 'Overview',
        paletteLabel: 'Security overview',
        href: '/dashboard/security',
        shortcut: 'g r',
        exact: true,
      },
      { id: 'security-detections', label: 'Detections', href: '/dashboard/security/detections' },
      {
        id: 'security-rules',
        label: 'Rules',
        paletteLabel: 'Detection rules',
        href: '/dashboard/security/rules',
        shortcut: 'g n',
        pages: [
          { id: 'security-rules', label: 'Rules', paletteLabel: 'Detection rules', href: '/dashboard/security/rules' },
          { id: 'security-detectors', label: 'Detectors', paletteLabel: 'Detectors', href: '/dashboard/security/detectors' },
          { id: 'security-exceptions', label: 'Exceptions', paletteLabel: 'Rule exceptions', href: '/dashboard/security/exceptions' },
          { id: 'security-log-sources', label: 'Log sources', paletteLabel: 'Log sources', href: '/dashboard/security/log-sources' },
          {
            id: 'security-sources',
            label: 'Sources',
            paletteLabel: 'Rule sources',
            href: '/dashboard/security/rules/sources',
            also: ['/dashboard/security/rules/sync-results'],
            keywords: ['sigmahq', 'repositories', 'sync results'],
          },
        ],
      },
      { id: 'security-entities', label: 'Entities', paletteLabel: 'Entity risk scores', href: '/dashboard/security/entities' },
      {
        id: 'security-coverage',
        label: 'Coverage',
        paletteLabel: 'ATT&CK coverage',
        href: '/dashboard/security/coverage',
        pages: [
          { id: 'security-coverage', label: 'ATT&CK', paletteLabel: 'ATT&CK coverage', href: '/dashboard/security/coverage' },
          { id: 'security-compliance', label: 'Compliance', paletteLabel: 'Compliance tags', href: '/dashboard/security/compliance' },
        ],
      },
    ],
  },
  {
    id: 'manage',
    label: 'Manage',
    items: [
      { id: 'projects', label: 'Projects', href: '/dashboard/projects', shortcut: 'g p' },
      { id: 'settings', label: 'Settings', href: '/dashboard/settings/general', activePath: '/dashboard/settings', shortcut: 'g x' },
    ],
  },
  {
    id: 'help',
    label: 'Help',
    items: [
      { id: 'docs', label: 'Docs', href: 'https://logtide.dev/docs', external: true },
      {
        id: 'github',
        label: 'GitHub',
        href: 'https://github.com/logtide-dev/logtide',
        external: true,
      },
    ],
  },
];

/** Instance admin entry: rendered between Manage and Help, only for admins. */
export const ADMIN_NAV_ITEM: NavItem = {
  id: 'admin',
  label: 'Instance admin',
  href: '/dashboard/admin',
  adminOnly: true,
};

/** Every regular sidebar destination in display order, groups replaced by their children (the admin entry is separate). */
export function flatNavItems(): NavItem[] {
  return NAV_SECTIONS.flatMap((s) => s.items.flatMap((i) => i.children ?? [i]));
}

/** The tab a page is under: the longest path that holds it. */
export function activeNavPage(pages: NavPage[], pathname: string): NavPage | null {
  let best: { page: NavPage; length: number } | null = null;
  for (const page of pages) {
    for (const path of [page.href, ...(page.also ?? [])]) {
      if ((pathname === path || pathname.startsWith(path + '/')) && path.length > (best?.length ?? 0)) {
        best = { page, length: path.length };
      }
    }
  }
  return best?.page ?? null;
}

/** The pages of a group: its href and everything below it. */
export function isInNavGroup(group: NavItem, pathname: string): boolean {
  return pathname === group.href || pathname.startsWith(group.href + '/');
}

/** One of the group's children is the active item. */
export function isNavGroupActive(group: NavItem, pathname: string, search = ''): boolean {
  return (group.children ?? []).some((c) => isNavItemActive(c, pathname, search));
}

function matchesActiveQuery(item: NavItem, pathname: string, search: string): boolean {
  const q = item.activeQuery;
  if (!q || !pathname.startsWith(q.pathPrefix)) return false;
  return new URLSearchParams(search).get(q.param) === q.value;
}

/** `search` is the query string of the page (with or without the leading `?`). */
export function isNavItemActive(item: NavItem, pathname: string, search = ''): boolean {
  if (item.external) return false;
  if (matchesActiveQuery(item, pathname, search)) return true;
  const claimed = [...flatNavItems(), ADMIN_NAV_ITEM].some(
    (other) => other !== item && matchesActiveQuery(other, pathname, search),
  );
  if (claimed) return false;
  // A page with an entry of its own does not light up the entry above it too.
  const ownEntry = flatNavItems().some(
    (other) => other.href.startsWith(item.href + '/') && (pathname === other.href || pathname.startsWith(other.href + '/')),
  );
  if (ownEntry) return false;
  if (item.pages) return activeNavPage(item.pages, pathname) !== null;
  if (item.exact) return pathname === item.href || (item.activePrefixes ?? []).some((p) => pathname.startsWith(p));
  const base = item.activePath ?? item.href;
  return pathname === base || pathname.startsWith(base + '/') || pathname === item.href;
}
