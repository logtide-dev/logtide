/**
 * The one navigation definition. Sidebar, mobile drawer, command palette and the
 * `g` shortcut registration all read this module, so they cannot drift apart.
 * Plain data plus two pure helpers: no Svelte imports, so stores can import it.
 */

export interface NavItem {
  id: string;
  label: string;
  /** Unambiguous name for the command palette when the sidebar label relies on its section (e.g. Overview) */
  paletteLabel?: string;
  /** Title of the page when the menu says it differently (All rules). */
  title?: string;
  /** Other words the command palette finds it by. */
  keywords?: string[];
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
  /** Also active on these paths and the pages under them, which are then of no other entry. */
  activePrefixes?: string[];
  /**
   * A group: the sidebar shows the children under it, open inside the group's
   * area (its href and the pages below it) and closed elsewhere. The group row
   * itself is never the active item; flatNavItems lists the children instead.
   */
  children?: NavItem[];
  /** A group whose pages do not share a path: its area is the pages of its children, not what is below its href. */
  areaOfChildren?: boolean;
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
            activePrefixes: ['/dashboard/metrics/hosts', '/dashboard/metrics/services'],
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
      { id: 'security-detections', label: 'Detections', href: '/dashboard/security/detections', shortcut: 'g f' },
      { id: 'security-entities', label: 'Entities', paletteLabel: 'Entity risk scores', href: '/dashboard/security/entities', shortcut: 'g j' },
      {
        id: 'rules',
        label: 'Rules',
        href: '/dashboard/security/rules',
        areaOfChildren: true,
        children: [
          { id: 'security-rules', label: 'All rules', title: 'Rules', paletteLabel: 'Detection rules', href: '/dashboard/security/rules', shortcut: 'g n' },
          { id: 'security-detectors', label: 'Detectors', href: '/dashboard/security/detectors', shortcut: 'g 1' },
          { id: 'security-exceptions', label: 'Exceptions', paletteLabel: 'Rule exceptions', href: '/dashboard/security/exceptions', shortcut: 'g 2' },
        ],
      },
      {
        id: 'reports',
        label: 'Reports',
        href: '/dashboard/security/coverage',
        areaOfChildren: true,
        children: [
          { id: 'security-coverage', label: 'ATT&CK coverage', href: '/dashboard/security/coverage', shortcut: 'g k' },
          { id: 'security-compliance', label: 'Compliance', href: '/dashboard/security/compliance', shortcut: 'g 3' },
        ],
      },
      {
        id: 'setup',
        label: 'Setup',
        href: '/dashboard/security/log-sources',
        areaOfChildren: true,
        children: [
          { id: 'security-log-sources', label: 'Log sources', href: '/dashboard/security/log-sources', shortcut: 'g z' },
          {
            id: 'security-sources',
            label: 'Rule sources',
            href: '/dashboard/security/rules/sources',
            shortcut: 'g 4',
            activePrefixes: ['/dashboard/security/rules/sync-results'],
            keywords: ['sigmahq', 'repositories', 'sync results'],
          },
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
  shortcut: 'g 5',
  adminOnly: true,
};

/** Every regular sidebar destination in display order, groups replaced by their children (the admin entry is separate). */
export function flatNavItems(): NavItem[] {
  return NAV_SECTIONS.flatMap((s) => s.items.flatMap((i) => i.children ?? [i]));
}

/** The path itself or a page below it. */
const isAtOrBelow = (pathname: string, path: string) => pathname === path || pathname.startsWith(path + '/');

/** The pages of a group: its href and everything below it, or the pages of its children. */
export function isInNavGroup(group: NavItem, pathname: string): boolean {
  return group.areaOfChildren ? isNavGroupActive(group, pathname) : isAtOrBelow(pathname, group.href);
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
    (other) =>
      other !== item &&
      [other.href, ...(other.activePrefixes ?? [])].some((p) => p.startsWith(item.href + '/') && isAtOrBelow(pathname, p)),
  );
  if (ownEntry) return false;
  if (item.activePrefixes?.some((p) => isAtOrBelow(pathname, p))) return true;
  if (item.exact) return pathname === item.href;
  return isAtOrBelow(pathname, item.activePath ?? item.href) || pathname === item.href;
}
