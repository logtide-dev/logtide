import { describe, it, expect, beforeEach } from 'vitest';
import { db } from '../../../database/index.js';
import { createTestContext, createTestAlertRule, createTestProject } from '../../helpers/factories.js';
import { alertsService, type AlertRule } from '../../../modules/alerts/service.js';
import type { McpAccessContext } from '../../../modules/mcp/access-context.js';
import { toAlertRuleView, toAlertHistoryView } from '../../../modules/mcp/alert-views.js';
import { toChannelView } from '../../../modules/mcp/views/channels.js';

function ctx(over: Partial<McpAccessContext> = {}): McpAccessContext {
  return {
    credential: 'access_token',
    credentialId: 'cred',
    projects: [],
    scopes: new Set(['alerts']),
    fullOrganizations: new Set(),
    ...over,
  };
}

function rule(over: Partial<AlertRule> = {}): AlertRule {
  return {
    id: 'r1', organizationId: 'org1', projectId: 'p1', name: 'High errors', enabled: true,
    service: 'api', level: ['error'], threshold: 10, timeWindow: 5, alertType: 'threshold',
    baselineType: null, deviationMultiplier: null, minBaselineValue: null, cooldownMinutes: null,
    sustainedMinutes: null,
    emailRecipients: ['secret-person@example.com'],
    webhookUrl: 'https://hooks.example.com/SECRET-TOKEN',
    metadataFilters: [{ key: 'tenant', operator: 'eq', value: 'hidden-filter-value' }] as any,
    query: null, state: 'ok', lastTriggeredAt: new Date('2026-01-02T03:04:05Z'), lastEvaluatedAt: null,
    lastNotifiedAt: null, snoozedUntil: null, renotifyMinutes: null, metricConfig: null,
    spanConfig: null, lastError: null, lastErrorAt: null, lastGap: null,
    createdAt: new Date(), updatedAt: new Date(),
    ...over,
  };
}

describe('toChannelView', () => {
  it('copies only id, name, type and enabled', () => {
    const view = toChannelView({
      id: 'c1', organizationId: 'org1', name: 'Hook', type: 'webhook', enabled: true, description: 'DESC-MARKER',
      config: { url: 'https://hooks.example.com/SECRET' }, createdAt: new Date(), updatedAt: new Date(),
    } as any);
    expect(view).toEqual({ id: 'c1', name: 'Hook', type: 'webhook', enabled: true });
    expect(JSON.stringify(view)).not.toMatch(/SECRET|DESC-MARKER/);
  });
});

describe('toAlertRuleView', () => {
  it('never exposes delivery secrets or filters', () => {
    const view = toAlertRuleView(rule(), ctx({ projects: [{ id: 'p1', name: 'Proj', organizationId: 'org1' }] }));
    const json = JSON.stringify(view);
    expect(json).not.toContain('secret-person@example.com');
    expect(json).not.toContain('SECRET-TOKEN');
    expect(json).not.toContain('hidden-filter-value');
    expect(json).not.toMatch(/webhookUrl|emailRecipients|metadataFilters/);
    expect(view.projectName).toBe('Proj');
    expect(view.scope).toBe('project');
    expect(view.lastTriggeredAt).toBe('2026-01-02T03:04:05.000Z');
    expect(view.condition.timeWindowMinutes).toBe(5);
  });

  it('reduces a metric config to name, aggregation, operator and threshold', () => {
    const view = toAlertRuleView(
      rule({
        alertType: 'metric',
        metricConfig: {
          query: {
            projectIds: ['p1'],
            queries: [{ id: 'A', metricName: 'system.cpu', aggregation: 'avg', filters: [{ secret: 'x' }], groupBy: [] }],
            formulas: [],
          },
          condition: 'above', threshold: 90, window: '5m', forEvaluations: 3, severity: 'high',
        } as any,
      }),
      ctx(),
    );
    expect(view.condition.metric).toEqual({
      metricName: 'system.cpu', aggregation: 'avg', operator: 'above', threshold: 90,
    });
    expect(JSON.stringify(view)).not.toContain('"secret"');
  });

  it('MR03 reduces a span config to measure, operator, threshold, window, group by and minimum spans', () => {
    const view = toAlertRuleView(
      rule({
        alertType: 'span',
        threshold: 0,
        timeWindow: 5,
        level: [],
        spanConfig: {
          measure: 'p95Ms',
          filters: { service: ['SERVICE-MARKER'], operation: 'OPERATION-MARKER', attr: 'user.id:ATTR-MARKER' },
          groupBy: ['service', 'attr:http.route'],
          condition: 'above',
          threshold: 500,
          window: '5m',
          forEvaluations: 2,
          severity: 'high',
          minSpans: 10,
        },
        lastError: 'ERROR-MARKER',
      }),
      ctx(),
    );
    expect(view.condition.span).toEqual({
      measure: 'p95Ms', operator: 'above', threshold: 500, window: '5m', groupBy: ['service', 'attr:http.route'], minSpans: 10,
    });
    expect(view.condition.metric).toBeNull();
    expect(view.condition.threshold).toBeNull();
    expect(view.condition.timeWindowMinutes).toBeNull();
    expect(JSON.stringify(view)).not.toMatch(/MARKER/);
  });

  it('says when a rule could not be checked, without the reason', () => {
    const view = toAlertRuleView(
      rule({
        state: 'firing',
        lastEvaluatedAt: new Date('2026-01-02T03:00:00Z'),
        lastError: 'ERROR-MARKER',
        lastErrorAt: '2026-01-02T03:20:00.000Z',
      }),
      ctx(),
    );
    expect(view).toMatchObject({
      state: 'firing',
      lastEvaluatedAt: '2026-01-02T03:00:00.000Z',
      lastErrorAt: '2026-01-02T03:20:00.000Z',
    });
    expect(JSON.stringify(view)).not.toMatch(/MARKER/);
  });

  it('shows no span condition on log and metric rules', () => {
    expect(toAlertRuleView(rule(), ctx()).condition.span).toBeNull();
  });

  it('marks org-wide rules', () => {
    const view = toAlertRuleView(rule({ projectId: null }), ctx());
    expect(view.scope).toBe('organization');
    expect(view.projectId).toBeNull();
    expect(view.projectName).toBeNull();
  });
});

describe('toAlertHistoryView', () => {
  const row = (projectId: string | null) => ({
    id: 'h1', ruleId: 'r1', ruleName: 'High errors', projectId, projectName: null,
    triggeredAt: new Date('2026-01-02T03:04:05Z'), logCount: 42, baselineMetadata: null,
    notified: true, error: 'smtp boom', threshold: 10, timeWindow: 5, service: null, level: ['error'],
    alertType: 'threshold', metricMetadata: null, query: null, metadataFilters: [],
    organizationId: 'org1',
  }) as any;

  it('redacts the count of org-wide rows without full organization reach', () => {
    const v = toAlertHistoryView(row(null), ctx());
    expect(v).toMatchObject({ scope: 'organization', value: null, valueRedacted: true });
    expect(JSON.stringify(v)).not.toContain('smtp boom');
  });

  it('keeps the count of org-wide rows with full reach', () => {
    const v = toAlertHistoryView(row(null), ctx({ fullOrganizations: new Set(['org1']) }));
    expect(v).toMatchObject({ value: 42, valueRedacted: false });
  });

  it('always carries the count of project rows', () => {
    const v = toAlertHistoryView(row('p1'), ctx());
    expect(v).toMatchObject({ scope: 'project', value: 42, valueRedacted: false, projectId: 'p1' });
  });
});

describe('toAlertHistoryView span rows', () => {
  const spanRow = {
    id: 'h3', ruleId: 'r3', ruleName: 'Slow API', projectId: 'p1', projectName: null,
    triggeredAt: new Date('2026-01-02T03:04:05Z'), logCount: 0, baselineMetadata: null,
    notified: true, error: null, threshold: 0, timeWindow: 5, service: null, level: [],
    alertType: 'span', query: null, metadataFilters: [], organizationId: 'org1', metricQueryProjectIds: null,
    metricMetadata: {
      value: 650, threshold: 500, condition: 'above', labels: { operation: 'LABEL-MARKER' }, group_key: 'GROUPKEY-MARKER',
      span: { analyze_query: 'ANALYZE-MARKER' },
    },
  } as any;

  it('MR04 reports the observed value and the real threshold, without labels or links', () => {
    const v = toAlertHistoryView(spanRow, ctx({ projects: [{ id: 'p1', name: 'P', organizationId: 'org1' }] }));
    expect(v).toMatchObject({ alertType: 'span', scope: 'project', value: 650, threshold: 500, valueRedacted: false });
    expect(JSON.stringify(v)).not.toMatch(/MARKER/);
  });

  it('is never redacted: a span rule is never organization wide', () => {
    const v = toAlertHistoryView(spanRow, ctx());
    expect(v).toMatchObject({ value: 650, valueRedacted: false });
  });
});

describe('toAlertHistoryView metric rows', () => {
  const metricRow = (projectId: string | null) => ({
    id: 'h2', ruleId: 'r2', ruleName: 'CPU high', projectId, projectName: null,
    triggeredAt: new Date('2026-01-02T03:04:05Z'), logCount: 0, baselineMetadata: null,
    notified: true, error: null, threshold: 0, timeWindow: 0, service: null, level: [],
    alertType: 'metric', query: null, metadataFilters: [], organizationId: 'org1',
    metricMetadata: {
      value: 93.5, threshold: 90, condition: 'above', labels: { host: 'LABEL-MARKER' }, group_key: 'GROUPKEY-MARKER',
    },
  }) as any;

  it('reports the observed value and real threshold on project rows', () => {
    const v = toAlertHistoryView(
      { ...metricRow('p1'), metricQueryProjectIds: ['p1'] },
      ctx({ projects: [{ id: 'p1', name: 'P', organizationId: 'org1' }] }),
    );
    expect(v).toMatchObject({ alertType: 'metric', value: 93.5, threshold: 90, valueRedacted: false });
  });

  it('redacts the value of org-wide metric rows without full reach', () => {
    const v = toAlertHistoryView(metricRow(null), ctx());
    expect(v).toMatchObject({ value: null, valueRedacted: true, threshold: 90 });
  });

  it('shows the value of org-wide metric rows with full reach', () => {
    const v = toAlertHistoryView(metricRow(null), ctx({ fullOrganizations: new Set(['org1']) }));
    expect(v).toMatchObject({ value: 93.5, valueRedacted: false });
  });

  it('treats a project metric row as organization-wide unless its query lists reachable projects only', () => {
    const projects = [{ id: 'p1', name: 'P', organizationId: 'org1' }];
    const withIds = (ids: string[] | null) => ({ ...metricRow('p1'), metricQueryProjectIds: ids });
    expect(toAlertHistoryView(withIds(null), ctx({ projects }))).toMatchObject({ value: null, valueRedacted: true });
    expect(toAlertHistoryView(withIds([]), ctx({ projects }))).toMatchObject({ value: null, valueRedacted: true });
    expect(toAlertHistoryView(withIds(['p1']), ctx({ projects }))).toMatchObject({ value: 93.5, valueRedacted: false });
    expect(toAlertHistoryView(withIds(['p1', 'p9']), ctx({ projects }))).toMatchObject({ value: null, valueRedacted: true });
    expect(
      toAlertHistoryView(withIds(null), ctx({ projects, fullOrganizations: new Set(['org1']) })),
    ).toMatchObject({ value: 93.5, valueRedacted: false });
  });

  it('copies nothing else out of metricMetadata', () => {
    const json = JSON.stringify(toAlertHistoryView(metricRow('p1'), ctx()));
    expect(json).not.toContain('LABEL-MARKER');
    expect(json).not.toContain('GROUPKEY-MARKER');
  });

  it('yields null for absent or non-finite values', () => {
    // The query lists p1 and the context reaches p1, so this is not the redaction path.
    const r = { ...metricRow('p1'), metricQueryProjectIds: ['p1'] };
    r.metricMetadata = { value: 'x', threshold: null };
    const reaching = ctx({ projects: [{ id: 'p1', name: 'P', organizationId: 'org1' }] });
    expect(toAlertHistoryView(r, reaching)).toMatchObject({ value: null, threshold: null, valueRedacted: false });
  });
});

describe('alertsService.getAlertHistoryForProjects', () => {
  beforeEach(async () => {
    await db.deleteFrom('alert_history').execute();
    await db.deleteFrom('alert_rules').execute();
  });

  async function seed() {
    const { organization, project: a, user } = await createTestContext();
    const b = await createTestProject({ organizationId: organization.id, userId: user.id });
    const c = await createTestProject({ organizationId: organization.id, userId: user.id });
    const other = await createTestContext();
    const mk = async (orgId: string, projectId: string | null, name: string, at: number, count: number) => {
      const r = await createTestAlertRule({ organizationId: orgId, projectId, name });
      await db.insertInto('alert_history').values({
        rule_id: r.id, triggered_at: new Date(Date.UTC(2026, 0, 1, 0, at)), log_count: count, notified: true,
      }).execute();
      return r;
    };
    await mk(organization.id, a.id, 'A', 1, 1);
    await mk(organization.id, b.id, 'B', 2, 2);
    await mk(organization.id, null, 'ORG', 3, 3);
    await mk(organization.id, c.id, 'C', 4, 4);
    await mk(other.organization.id, null, 'OTHER-ORG', 5, 5);
    await mk(other.organization.id, other.project.id, 'OTHER-PROJ', 6, 6);
    return { organization, a, b, c };
  }

  it('returns only the given projects plus org-wide rows', async () => {
    const { organization, a, b } = await seed();
    const res = await alertsService.getAlertHistoryForProjects({
      organizationId: organization.id, projectIds: [a.id, b.id], includeOrgWide: true, limit: 50, offset: 0,
    });
    expect(res.history.map((h) => h.ruleName)).toEqual(['ORG', 'B', 'A']);
    expect(res.total).toBe(3);
  });

  it('leaves org-wide rows out when not included', async () => {
    const { organization, a } = await seed();
    const res = await alertsService.getAlertHistoryForProjects({
      organizationId: organization.id, projectIds: [a.id], includeOrgWide: false, limit: 50, offset: 0,
    });
    expect(res.history.map((h) => h.ruleName)).toEqual(['A']);
    expect(res.total).toBe(1);
  });

  it('returns org-wide rows alone when no projects are given', async () => {
    const { organization } = await seed();
    const res = await alertsService.getAlertHistoryForProjects({
      organizationId: organization.id, projectIds: [], includeOrgWide: true, limit: 50, offset: 0,
    });
    expect(res.history.map((h) => h.ruleName)).toEqual(['ORG']);
  });

  it('returns empty without projects or org-wide', async () => {
    const { organization } = await seed();
    const res = await alertsService.getAlertHistoryForProjects({
      organizationId: organization.id, projectIds: [], includeOrgWide: false, limit: 50, offset: 0,
    });
    expect(res).toEqual({ history: [], total: 0 });
  });

  it('filters by rule and paginates newest first', async () => {
    const { organization, a, b } = await seed();
    const page = await alertsService.getAlertHistoryForProjects({
      organizationId: organization.id, projectIds: [a.id, b.id], includeOrgWide: true, limit: 1, offset: 1,
    });
    expect(page.history.map((h) => h.ruleName)).toEqual(['B']);
    expect(page.total).toBe(3);
    const ruleId = page.history[0].ruleId;
    const byRule = await alertsService.getAlertHistoryForProjects({
      organizationId: organization.id, projectIds: [a.id, b.id], includeOrgWide: true, ruleId, limit: 50, offset: 0,
    });
    expect(byRule.history.map((h) => h.ruleName)).toEqual(['B']);
    expect(byRule.total).toBe(1);
  });
});
