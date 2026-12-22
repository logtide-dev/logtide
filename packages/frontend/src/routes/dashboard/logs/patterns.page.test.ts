// The patterns view inside the logs explorer: switching to it, and what its
// actions do to the query.

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const h = vi.hoisted(() => {
  const zr: Record<string, (e: { offsetX: number; offsetY: number }) => void> = {};
  const chart = {
    setOption: () => {},
    on: () => {},
    dispose: () => {},
    resize: () => {},
    getZr: () => ({
      on: (event: string, fn: (e: { offsetX: number; offsetY: number }) => void) => {
        zr[event] = fn;
      },
      off: () => {},
    }),
    // One pixel is one second after 10:00:00 UTC (histogram buckets start there).
    convertFromPixel: (_finder: unknown, x: number) => Date.UTC(2026, 9, 21, 10, 0, 0) + x * 1000,
    containPixel: () => true,
  };
  return {
    zr,
    chart,
    goto: vi.fn(),
    navCallbacks: [] as Array<(nav: { to: { url: URL } | null }) => void>,
    getLogs: vi.fn(),
    getLogById: vi.fn(),
    getHistogram: vi.fn(),
    getFacets: vi.fn(),
    getFields: vi.fn(),
    getLogContext: vi.fn(),
    createLogsWebSocket: vi.fn(),
    getProjects: vi.fn(),
    getProjectDataAvailability: vi.fn(),
    getLogIdentifiers: vi.fn(),
    getLogIdentifiersBatch: vi.fn(),
    getCorrelatedLogs: vi.fn(),
    saved: { list: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn() },
    copyToClipboard: vi.fn(),
    completeItem: vi.fn(),
    getLogPatterns: vi.fn(),
  };
});

vi.mock('$app/navigation', () => ({
  goto: h.goto,
  afterNavigate: (cb: (nav: { to: { url: URL } | null }) => void) => {
    h.navCallbacks.push(cb);
  },
  beforeNavigate: () => {},
  invalidate: async () => {},
  invalidateAll: async () => {},
}));

vi.mock('$lib/api/logs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('$lib/api/logs')>();
  return {
    ...actual,
    logsAPI: {
      getLogs: h.getLogs,
      getLogById: h.getLogById,
      getHistogram: h.getHistogram,
      getFacets: h.getFacets,
      getFields: h.getFields,
      getLogContext: h.getLogContext,
      createLogsWebSocket: h.createLogsWebSocket,
    },
  };
});

vi.mock('$lib/api/log-patterns', async (importOriginal) => ({
  ...(await importOriginal<typeof import('$lib/api/log-patterns')>()),
  getLogPatterns: h.getLogPatterns,
}));

vi.mock('$lib/api/projects', () => ({
  ProjectsAPI: class {
    getProjects = h.getProjects;
    getProjectDataAvailability = h.getProjectDataAvailability;
  },
}));

vi.mock('$lib/api/correlation', () => ({
  correlationAPI: {
    getLogIdentifiers: h.getLogIdentifiers,
    getLogIdentifiersBatch: h.getLogIdentifiersBatch,
    getCorrelatedLogs: h.getCorrelatedLogs,
  },
}));

vi.mock('$lib/api/saved-searches', () => ({ savedSearchesAPI: h.saved }));
vi.mock('$lib/api/exceptions', () => ({ getExceptionByLogId: vi.fn().mockResolvedValue(null) }));
vi.mock('$lib/utils/clipboard', () => ({ copyToClipboard: h.copyToClipboard }));
vi.mock('$lib/stores/checklist', () => ({ checklistStore: { completeItem: h.completeItem } }));
vi.mock('echarts', () => ({ init: () => h.chart }));

vi.mock('$lib/components/app/ScopeBar.svelte', async () => ({
  default: (await import('$lib/components/search/test-stubs/ScopeBarStub.svelte')).default,
}));
vi.mock('$lib/components/app/KeyValueTable.svelte', async () => ({
  default: (await import('$lib/components/search/test-stubs/KeyValueTableStub.svelte')).default,
}));

import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';
import { tick } from 'svelte';
import { get } from 'svelte/store';
import Page from './+page.svelte';
import { page } from '$app/state';
import { LogQueryError, type LogEntry } from '$lib/api/logs';
import { scopeStore } from '$lib/stores/scope';
import { organizationStore } from '$lib/stores/organization';
import { authStore } from '$lib/stores/auth';
import { shortcutsStore } from '$lib/stores/shortcuts';
import { displayPreferences } from '$lib/stores/display-preferences';
import { toastStore } from '$lib/stores/toast';
import { makeLog, resetLogIds, deferred, FakeWebSocket } from '$lib/components/search/test-fixtures';
import { chooseSelectOption } from '$lib/test-utils/select-field';

const NOW = new Date('2026-10-21T10:42:13.000Z');

const ORG = {
  id: 'org-1',
  name: 'Acme',
  slug: 'acme',
  ownerId: 'u1',
  role: 'owner' as const,
  retentionDays: 90,
  createdAt: new Date('2026-01-01T00:00:00.000Z'),
  updatedAt: new Date('2026-01-01T00:00:00.000Z'),
};

const PROJECTS = [
  { id: 'p1', name: 'Shop', organizationId: 'org-1' },
  { id: 'p2', name: 'Billing', organizationId: 'org-1' },
];

type Params = Record<string, unknown>;

function response(logs: LogEntry[], extra: Partial<{ total: number; hasMore: boolean; nextCursor: string }> = {}) {
  return { logs, total: extra.total ?? logs.length, hasMore: extra.hasMore ?? false, limit: 50, offset: 0, ...extra };
}

function logsList(n: number, prefix = 'row', projectId = 'p1'): LogEntry[] {
  return Array.from({ length: n }, (_, i) =>
    makeLog({
      projectId,
      message: `${prefix}-${i}`,
      time: new Date(NOW.getTime() - (i + 1) * 1000).toISOString(),
    }),
  );
}

function logsCall(index = -1): Params {
  return h.getLogs.mock.calls.at(index)?.[0] as Params;
}

function lastGotoUrl(): URL {
  const call = h.goto.mock.calls.at(-1);
  if (!call) throw new Error('goto was never called');
  return new URL(String(call[0]), 'http://localhost');
}

async function settle() {
  for (let i = 0; i < 5; i++) {
    await Promise.resolve();
    await tick();
  }
}

async function renderPage(path = '/dashboard/logs') {
  (page as { url: URL }).url = new URL(`http://localhost${path}`);
  const utils = render(Page);
  await waitFor(() => expect(h.getProjects).toHaveBeenCalled());
  await settle();
  return utils;
}

function queryInput(): HTMLInputElement {
  return screen.getByRole('combobox', { name: 'Log query' }) as HTMLInputElement;
}

const clientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');

beforeEach(() => {
  vi.useRealTimers();
  vi.setSystemTime(NOW);
  localStorage.clear();
  sessionStorage.clear();
  resetLogIds();
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 360 });
  for (const k of Object.keys(h.zr)) delete h.zr[k];
  h.navCallbacks.length = 0;
  h.goto.mockReset();
  h.getLogs.mockReset().mockResolvedValue(response([]));
  h.getLogById.mockReset().mockResolvedValue(null);
  h.getHistogram.mockReset().mockResolvedValue({ buckets: [], bucketSeconds: 60, total: 0, from: '', to: '' });
  h.getFacets.mockReset().mockResolvedValue({ facets: [], sampleSize: 0 });
  h.getFields.mockReset().mockResolvedValue([]);
  h.getLogContext.mockReset().mockResolvedValue({ before: [], current: null, after: [], applied: { service: null, hostname: null } });
  h.createLogsWebSocket.mockReset();
  h.getProjects.mockReset().mockResolvedValue({ projects: PROJECTS });
  h.getProjectDataAvailability.mockReset().mockResolvedValue({ logs: ['p1', 'p2'], traces: [], metrics: [] });
  h.getLogIdentifiers.mockReset().mockResolvedValue([]);
  h.getLogIdentifiersBatch.mockReset().mockResolvedValue({});
  h.getCorrelatedLogs.mockReset();
  h.saved.list.mockReset().mockResolvedValue([]);
  h.copyToClipboard.mockReset().mockResolvedValue(true);
  h.completeItem.mockReset();
  displayPreferences.set({ hour12: false, timeZone: 'UTC' });
  scopeStore.set({ projectIds: [], range: { kind: 'preset', preset: '1h' } });
  authStore.setAuth({ id: 'u1', email: 'a@b.c', name: 'Ada' }, 'token-1');
  organizationStore.setCurrentOrganization(ORG);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (clientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', clientHeight);
  else delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
});


const PATTERN = {
  id: 'p1',
  template: 'job <num> done',
  service: 'api',
  count: 40,
  share: 1,
  sampled: 40,
  levels: { info: 40 },
  examples: ['job 1 done'],
  trend: [1, 2],
  regex: '^job .* done$',
  query: 'service:api ~("^job .* done$")',
  approximate: false,
};

describe('logs page: patterns view', () => {
  beforeEach(() => {
    h.getLogPatterns.mockReset().mockResolvedValue({
      patterns: [PATTERN],
      other: null,
      sampled: 40,
      total: 40,
      exact: true,
      totalEstimated: false,
      truncated: false,
      from: '',
      to: '',
    });
  });

  const openPattern = async () => {
    await fireEvent.click(await screen.findByRole('button', { name: /job <num> done/ }));
  };

  it('asks for the patterns of the committed query and window', async () => {
    await renderPage('/dashboard/logs?q=level%3Aerror');
    await fireEvent.click(screen.getByRole('button', { name: 'Patterns' }));
    await settle();
    expect(screen.getByRole('button', { name: 'Patterns' }).getAttribute('aria-pressed')).toBe('true');
    expect(h.getLogPatterns.mock.calls.at(-1)![1]).toMatchObject({
      projectId: ['p1', 'p2'],
      q: 'level:error',
      compare: 'previous',
    });
    expect(screen.getByRole('table')).toBeTruthy();
  });

  it('opens the logs of a pattern in the table', async () => {
    await renderPage('/dashboard/logs?q=level%3Aerror&view=patterns');
    await openPattern();
    await fireEvent.click(screen.getByRole('button', { name: 'Show logs' }));
    await settle();
    expect(queryInput().value).toBe(`level:error ${PATTERN.query}`);
    expect(logsCall().q).toBe(`level:error ${PATTERN.query}`);
    expect(screen.getByRole('button', { name: 'Table' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('excludes a pattern and stays on the patterns', async () => {
    await renderPage('/dashboard/logs?view=patterns');
    await openPattern();
    await fireEvent.click(screen.getByRole('button', { name: 'Exclude' }));
    await settle();
    expect(queryInput().value).toBe(`-(${PATTERN.query})`);
    expect(screen.getByRole('button', { name: 'Patterns' }).getAttribute('aria-pressed')).toBe('true');
  });

  it('builds an alert from the query and the pattern', async () => {
    await renderPage('/dashboard/logs?view=patterns');
    await openPattern();
    await fireEvent.click(screen.getByRole('button', { name: 'Create alert' }));
    const url = lastGotoUrl();
    expect(url.pathname).toBe('/dashboard/alerts');
    expect(url.searchParams.get('query')).toBe(PATTERN.query);
  });
});
