import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('$app/navigation', () => ({ goto: vi.fn() }));
const { extList } = vi.hoisted(() => ({ extList: [] as unknown[] }));
vi.mock('$lib/extensions/index', () => ({ extensions: extList }));
vi.mock('$lib/api/projects', () => ({
  projectsAPI: {
    getProjects: vi.fn(async () => ({
      projects: [{ id: 'p1', name: 'Backend', description: 'API' }],
    })),
  },
}));
vi.mock('$lib/api/custom-dashboards', () => ({
  customDashboardsAPI: {
    list: vi.fn(async () => [{ id: 'd-uuid-1', name: 'Overview board' }]),
  },
}));
vi.mock('$lib/api/monitoring', () => ({
  listMonitors: vi.fn(async () => ({
    monitors: [{ id: 'm1', name: 'Homepage', target: 'https://example.com' }],
  })),
}));
vi.mock('$lib/api/saved-searches', () => ({
  savedSearchesAPI: {
    list: vi.fn(async () => [
      {
        id: 's1',
        name: 'Checkout errors',
        visibility: 'organization',
        state: { q: 'level:error service:checkout', projectIds: ['p1'], range: '24h' },
      },
    ]),
  },
}));
vi.mock('$lib/api/incidents', () => ({
  incidentsAPI: {
    list: vi.fn(async () => ({
      incidents: [{ id: 'i1', title: 'Brute force on login', severity: 'high', status: 'open' }],
      total: 1,
    })),
  },
}));
vi.mock('$lib/api/auth', () => ({
  authAPI: { getAuthConfig: vi.fn(async () => ({})) },
}));
vi.mock('$lib/api/alerts', () => ({
  alertsAPI: {
    getAlertRules: vi.fn(async () => ({ alertRules: [{ id: 'r1', name: 'High errors' }] })),
  },
}));

import { registerDefaultPaletteProviders } from './providers';
import { listPaletteProviders, loadPaletteGroups, clearPaletteCache } from './registry';
import { organizationStore } from '$lib/stores/organization';
import { shortcutsStore } from '$lib/stores/shortcuts';
import { themeStore } from '$lib/stores/theme';
import { authStore } from '$lib/stores/auth';
import { authAPI } from '$lib/api/auth';
import Box from '@lucide/svelte/icons/box';
import type { FrontendExtension } from '$lib/extensions/types';

function ctx() {
  return { organizationId: 'org-1', projectId: null, signal: new AbortController().signal };
}

async function group(id: string) {
  const groups = await loadPaletteGroups(ctx());
  return groups.find((g) => g.provider === id)!;
}

describe('default palette providers', () => {
  beforeEach(() => {
    registerDefaultPaletteProviders();
    clearPaletteCache();
  });

  afterEach(() => {
    shortcutsStore.uninstall();
    vi.restoreAllMocks();
  });

  it('registers the default providers once, in the reserved order', () => {
    registerDefaultPaletteProviders();
    expect(listPaletteProviders().map((p) => `${p.id}:${p.order}`)).toEqual([
      'navigation:10',
      'actions:20',
      'projects:30',
      'saved-searches:35',
      'dashboards:40',
      'incidents:45',
      'monitors:50',
      'alert-rules:60',
      'settings:70',
    ]);
  });

  it('links entities to their pages', async () => {
    expect((await group('dashboards')).items[0].href).toBe('/dashboard?id=d-uuid-1');
    expect((await group('monitors')).items[0].href).toBe('/dashboard/uptime/m1');
    expect((await group('alert-rules')).items[0].href).toBe('/dashboard/alerts?edit=r1');
    expect((await group('incidents')).items[0].href).toBe('/dashboard/incidents/i1');
    expect((await group('projects')).items[0].href).toBe('/dashboard/projects/p1');
  });

  function setRole(role: 'owner' | 'admin' | 'member') {
    organizationStore.clear();
    organizationStore.setCurrentOrganization({
      id: 'org-1',
      name: 'Acme',
      slug: 'acme',
      ownerId: 'u1',
      role,
      createdAt: new Date('2026-01-01T00:00:00.000Z'),
      updatedAt: new Date('2026-01-01T00:00:00.000Z'),
    } as never);
  }

  it('lists the settings pages with the sidebar names', async () => {
    setRole('owner');
    const items = (await group('settings')).items;
    const byHref = Object.fromEntries(items.map((i) => [i.href, i.label]));
    expect(byHref).toMatchObject({
      '/dashboard/settings/account/profile': 'Profile',
      '/dashboard/settings/account/preferences': 'Preferences',
      '/dashboard/settings/account/security': 'Security',
      '/dashboard/settings/general': 'General',
      '/dashboard/settings/members': 'Members',
      '/dashboard/settings/usage': 'Usage',
      '/dashboard/settings/audit-log': 'Audit log',
      '/dashboard/settings/pii-masking': 'PII masking',
      '/dashboard/settings/pipelines': 'Pipelines',
      '/dashboard/settings/identifiers': 'Identifiers',
      '/dashboard/settings/notifications/destinations': 'Destinations',
      '/dashboard/settings/notifications/routing': 'Routing',
      '/dashboard/settings/notifications/digests': 'Digests',
      '/dashboard/settings/notifications/delivery-log': 'Delivery log',
    });
    expect(items.map((i) => i.href)).not.toContain('/dashboard/account');
    expect(items.map((i) => i.label)).not.toContain('Patterns');
  });

  it('hides admin-only settings pages from members', async () => {
    setRole('member');
    const hrefs = (await group('settings')).items.map((i) => i.href);
    expect(hrefs).not.toContain('/dashboard/settings/audit-log');
    expect(hrefs).toContain('/dashboard/settings/usage');
  });

  it('toggle theme action calls themeStore.toggle', async () => {
    const spy = vi.spyOn(themeStore, 'toggle');
    const actions = await group('actions');
    actions.items.find((i) => i.id === 'action:toggle-theme')!.onSelect!();
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it('offers the create and switch actions', async () => {
    const labels = (await group('actions')).items.map((i) => i.label);
    for (const label of [
      'Create project',
      'Create alert',
      'Create monitor',
      'Create dashboard',
      'Switch organization',
      'Toggle theme',
      'Toggle sidebar',
      'Keyboard shortcuts',
    ]) {
      expect(labels).toContain(label);
    }
  });

  it('navigation items show a shortcut only when registered', async () => {
    let nav = await group('navigation');
    expect(nav.items.every((i) => !i.shortcut)).toBe(true);

    shortcutsStore.install();
    nav = await group('navigation');
    expect(nav.items.find((i) => i.id === 'nav:logs')!.shortcut).toBe('g l');
    expect(nav.items.find((i) => i.id === 'nav:security-overview')!.label).toBe('Security overview');
    expect(nav.items.find((i) => i.id === 'nav:security-rules')!.shortcut).toBe('g n');
  });

  it('finds the pages behind the tabs by the names they had in the menu', async () => {
    const byLabel = Object.fromEntries((await group('navigation')).items.map((i) => [i.label, i.href]));
    expect(byLabel).toMatchObject({
      'Security overview': '/dashboard/security',
      Detections: '/dashboard/security/detections',
      'Detection rules': '/dashboard/security/rules',
      'Log sources': '/dashboard/security/log-sources',
      'Rule exceptions': '/dashboard/security/exceptions',
      'ATT&CK coverage': '/dashboard/security/coverage',
      'Compliance tags': '/dashboard/security/compliance',
      Detectors: '/dashboard/security/detectors',
      'Entity risk scores': '/dashboard/security/entities',
      'Rule sources': '/dashboard/security/rules/sources',
    });
  });

  it('navigation does not offer external links', async () => {
    const nav = await group('navigation');
    expect(nav.items.every((i) => !i.href!.startsWith('http'))).toBe(true);
  });

  it('lists saved searches that open in the explorer', async () => {
    const { savedSearchesAPI } = await import('$lib/api/saved-searches');
    const g = await group('saved-searches');
    expect(savedSearchesAPI.list).toHaveBeenCalledWith('org-1');
    expect(g.items[0].label).toBe('Checkout errors');
    const href = g.items[0].href!;
    expect(href.startsWith('/dashboard/logs?')).toBe(true);
    expect(href).toContain('saved=s1');
    expect(href).toContain('q=level');
  });

  it('lists open incidents for the organization', async () => {
    const { incidentsAPI } = await import('$lib/api/incidents');
    const g = await group('incidents');
    expect(incidentsAPI.list).toHaveBeenCalledWith(
      expect.objectContaining({ organizationId: 'org-1', status: ['open', 'investigating'] }),
    );
    expect(g.items[0].label).toBe('Brute force on login');
  });

  describe('extension admin pages', () => {
    const fxAdmin: FrontendExtension = {
      name: 'fx',
      isEnabled: (c) => c.extensions?.fx?.enabled === true,
      adminNav: [{ id: 'revenue', label: 'Revenue', href: '/dashboard/admin/ext/fx/revenue', icon: Box }],
    };

    beforeEach(() => {
      extList.splice(0, extList.length, fxAdmin);
      vi.mocked(authAPI.getAuthConfig).mockResolvedValue({
        authMode: 'standard',
        signupEnabled: true,
        extensions: { fx: { enabled: true } },
      } as never);
    });

    afterEach(() => {
      extList.splice(0, extList.length);
      authStore.clearAuth();
    });

    it('admins see extension admin pages', async () => {
      authStore.setAuth({ id: 'u1', email: 'a@b.c', name: 'A', is_admin: true } as never, 't');
      const nav = await group('navigation');
      const item = nav.items.find((i) => i.href === '/dashboard/admin/ext/fx/revenue');
      expect(item?.label).toBe('Revenue');
      expect(item?.keywords).toEqual(expect.arrayContaining(['admin', 'cloud']));
    });

    it('non admins never see extension admin pages', async () => {
      authStore.setAuth({ id: 'u1', email: 'a@b.c', name: 'A', is_admin: false } as never, 't');
      const nav = await group('navigation');
      expect(nav.items.some((i) => i.href.startsWith('/dashboard/admin/ext/'))).toBe(false);
    });

    it('does not fetch the auth config when no extension has admin pages', async () => {
      extList.splice(0, extList.length);
      authStore.setAuth({ id: 'u1', email: 'a@b.c', name: 'A', is_admin: true } as never, 't');
      vi.mocked(authAPI.getAuthConfig).mockClear();
      // Call the navigation provider alone: the settings provider fetches the config on its own.
      const navigation = listPaletteProviders().find((p) => p.id === 'navigation')!;
      const items = await navigation.items(ctx());
      expect(items.length).toBeGreaterThan(0);
      expect(authAPI.getAuthConfig).not.toHaveBeenCalled();
    });

    it('a hanging auth config does not hide the core navigation items', async () => {
      authStore.setAuth({ id: 'u1', email: 'a@b.c', name: 'A', is_admin: true } as never, 't');
      vi.mocked(authAPI.getAuthConfig).mockImplementation(() => new Promise(() => {}));
      const nav = await group('navigation');
      expect(nav.items.some((i) => i.href === '/dashboard/admin')).toBe(true);
      expect(nav.items.some((i) => i.href.startsWith('/dashboard/admin/ext/'))).toBe(false);
    }, 10000);
  });
});
