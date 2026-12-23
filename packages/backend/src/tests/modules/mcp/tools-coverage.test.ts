/** ATT&CK coverage, compliance evidence and rule readiness through MCP. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { COMPLIANCE_DISCLAIMER } from '@logtide/shared';
import { build } from '../../../server.js';
import { db } from '../../../database/index.js';
import { createTestProject } from '../../helpers/factories.js';
import { quietConsole, setup, type Setup } from '../siem/grouping/helpers.js';
import { mcpClient, orgToken, personIn, userToken } from './security-helpers.js';

const suggestions = vi.hoisted(() => vi.fn());
vi.mock('../../../modules/sigma/logsource/suggestion-service.js', async (original) => ({
  ...(await original<object>()),
  listSuggestions: suggestions,
}));

/** Any answer has to fit in the context of an assistant next to others. */
const MAX_CHARS = 40_000;

describe('MCP coverage tools', () => {
  let app: FastifyInstance;
  const { call } = mcpClient(() => app);
  beforeAll(async () => {
    app = await build({ logger: false });
    await app.ready();
  });
  afterAll(() => app.close());
  beforeEach(() => {
    quietConsole();
    suggestions.mockReset().mockResolvedValue({ suggestions: [{ service: 'edge', targets: [{ category: 'webserver' }] }], complete: true });
  });

  async function rule(
    s: Setup,
    title: string,
    over: { state?: string; projectId?: string | null; readiness?: string; missing?: string[]; techniques?: string[] } = {},
  ) {
    const projectId = over.projectId === undefined ? s.projectId : over.projectId;
    const { id } = await db
      .insertInto('sigma_rules')
      .values({
        organization_id: s.orgId,
        project_id: projectId,
        title,
        logsource: { product: 'linux' },
        detection: { selection: { message: 'x' }, condition: 'selection' },
        level: 'high',
        status: 'stable',
        state: over.state ?? 'production',
        category: 'security',
        mitre_techniques: over.techniques ?? ['T1110'],
      } as never)
      .returning('id')
      .executeTakeFirstOrThrow();
    if (over.readiness) {
      await db
        .insertInto('sigma_rule_readiness')
        .values({
          sigma_rule_id: id,
          project_id: projectId ?? s.projectId,
          organization_id: s.orgId,
          state: over.readiness,
          missing: over.missing ?? [],
        } as never)
        .execute();
    }
    return id;
  }

  it('gives totals and tactics, then the techniques of one, in a small answer', async () => {
    const s = await setup();
    await rule(s, 'Brute force', { readiness: 'can_match' });
    const h = await userToken((await personIn(s.orgId, 'member')).id);
    const all = await call(h, 'get_attack_coverage');
    expect(all.data.summary.covered).toBe(1);
    expect(all.data.note).toMatch(/not that you are protected/);
    expect(all.data.tactics.find((t: any) => t.tactic === 'credential-access')).toMatchObject({ covered: 1 });
    expect(all.data.techniques).toBeUndefined();
    const tactic = await call(h, 'get_attack_coverage', { tactic: 'credential-access', limit: 5 });
    expect(tactic.data.techniques).toHaveLength(5);
    expect(tactic.data.hasMore).toBe(true);
    const covered = await call(h, 'get_attack_coverage', { tactic: 'credential-access', state: 'covered' });
    expect(covered.data).toMatchObject({ total: 1, techniques: [{ id: 'T1110', rules: 1 }] });
    for (const a of [all, tactic]) expect(a.text.length).toBeLessThan(MAX_CHARS);
  });

  it('gives the rules of one technique; those of the organization only with full reach', async () => {
    const s = await setup();
    await createTestProject({ organizationId: s.orgId, userId: s.user.id });
    const own = await rule(s, 'Own', { readiness: 'missing_fields', missing: ['user.name'] });
    const wide = await rule(s, 'Wide secret', { projectId: null, readiness: 'can_match' });
    const full = await call(await orgToken(s.orgId, s.user.id), 'get_attack_technique', { technique: 't1110' });
    expect(full.data.rules.map((r: any) => r.ruleId).sort()).toEqual([own, wide].sort());
    expect(full.data.rules.find((r: any) => r.ruleId === own)).toMatchObject({ canMatch: 'missing_fields', missingFields: ['user.name'] });
    const partial = await orgToken(s.orgId, s.user.id, { projectIds: [s.projectId] });
    const some = await call(partial, 'get_attack_technique', { technique: 'T1110' });
    expect(some.data.rules.map((r: any) => r.ruleId)).toEqual([own]);
    expect(some.data.rulesNotShown).toEqual(expect.any(String));
    const steps = await call(partial, 'get_coverage_next_steps');
    expect(some.text + steps.text).not.toContain('Wide secret');
    expect((await call(partial, 'get_attack_technique', { technique: 'T0000' })).isError).toBe(true);
  });

  it('gives what the next steps are made of', async () => {
    const s = await setup();
    const tested = await rule(s, 'Tested', { state: 'test', readiness: 'can_match', techniques: ['T1110'] });
    const off = await rule(s, 'Switched off', { state: 'off', readiness: 'can_match', techniques: ['T1059'] });
    const blind = await rule(s, 'Blind', { readiness: 'no_logs', techniques: ['T1021'] });
    const res = await call(await userToken(s.user.id), 'get_coverage_next_steps');
    expect(res.isError, res.text).toBe(false);
    expect(res.data.readyInTest).toMatchObject({ rulesTotal: 1, techniquesTotal: 1, rules: [{ ruleId: tested, techniques: ['T1110'] }] });
    expect(res.data.readyButOff.rules).toMatchObject([{ ruleId: off }]);
    expect(res.data.waitingForLogs.rules).toMatchObject([{ ruleId: blind }]);
    expect(res.data.packsOff.length).toBeGreaterThan(0);
    expect(res.data.logSourcesToConfirm).toMatchObject([{ service: 'edge' }]);
    expect(res.text.length).toBeLessThan(MAX_CHARS);

    suggestions.mockClear();
    const member = await call(await userToken((await personIn(s.orgId, 'member')).id), 'get_coverage_next_steps');
    expect(member.data.logSourcesToConfirm).toBeUndefined();
    expect(suggestions).not.toHaveBeenCalled();
  });

  it('puts the disclaimer in every compliance answer and says what is missing', async () => {
    const s = await setup();
    await createTestProject({ organizationId: s.orgId, userId: s.user.id });
    await rule(s, 'Own');
    await rule(s, 'Wide secret', { projectId: null });
    const h = await userToken(s.user.id);
    const report = await call(h, 'get_compliance_report', { standard: 'nis2' });
    expect(report.data.disclaimer).toBe(COMPLIANCE_DISCLAIMER);
    expect(report.data.articles.length).toBeGreaterThan(0);
    // The rules are about a technique: proposed, and confirmed by nobody.
    const helped = report.data.articles.find((a: any) => a.missing.some((m: string) => m.includes('not looked at yet: 2')));
    expect(helped).toMatchObject({ helps: { confirmedRules: 0 }, found: { detections: 0 } });
    expect(report.text.replace(COMPLIANCE_DISCLAIMER, '')).not.toMatch(/\bcompl(y|ies|iant)\b|certified|passed/i);
    expect(report.text.length).toBeLessThan(MAX_CHARS);

    const one = await call(h, 'get_compliance_report', { standard: 'nis2', article: helped.article });
    expect(one.data.disclaimer).toBe(COMPLIANCE_DISCLAIMER);
    expect(one.data.rules.map((r: any) => r.title).sort()).toEqual(['Own', 'Wide secret']);
    const partial = await orgToken(s.orgId, s.user.id, { projectIds: [s.projectId] });
    const some = await call(partial, 'get_compliance_report', { standard: 'nis2', article: helped.article });
    expect(some.data.rules.map((r: any) => r.title)).toEqual(['Own']);
    expect((await call(h, 'get_compliance_report', { standard: 'nis2', article: 'nope' })).text).toMatch(/It has: /);
  });

  it('needs a project from a credential that reaches some of several, and answers nobody else', async () => {
    const s = await setup();
    const p2 = await createTestProject({ organizationId: s.orgId, userId: s.user.id });
    await createTestProject({ organizationId: s.orgId, userId: s.user.id });
    const partial = await orgToken(s.orgId, s.user.id, { projectIds: [s.projectId, p2.id] });
    const stranger = await setup();
    const outside = await orgToken(stranger.orgId, stranger.user.id);
    const asked: [string, object][] = [
      ['get_attack_coverage', {}],
      ['get_attack_technique', { technique: 'T1110' }],
      ['get_coverage_next_steps', {}],
      ['get_compliance_report', { standard: 'gdpr' }],
    ];
    for (const [name, args] of asked) {
      expect((await call(partial, name, { ...args })).text).toMatch(/projectId is required/);
      expect((await call(partial, name, { ...args, projectId: p2.id })).isError).toBe(false);
      expect((await call(outside, name, { ...args, projectId: s.projectId })).text).toBe('Project not found or not accessible');
      expect((await call(outside, name, { ...args, organizationId: s.orgId })).text).toBe('Organization not found or not accessible');
    }
  });

  it('says in the rule tools whether a rule can match', async () => {
    const s = await setup();
    const id = await rule(s, 'Blind', { readiness: 'missing_fields', missing: ['src_ip'] });
    await rule(s, 'Unchecked');
    const h = await orgToken(s.orgId, s.user.id);
    const list = await call(h, 'list_sigma_rules', { readiness: 'missing_fields' });
    expect(list.data.rules).toMatchObject([{ id, readiness: { state: 'missing_fields', missingFields: ['src_ip'] } }]);
    expect((await call(h, 'get_sigma_rule', { ruleId: id })).data.rule.readiness).toMatchObject({ state: 'missing_fields', projectsChecked: 1 });
    const unchecked = (await call(h, 'list_sigma_rules', { search: 'Unchecked' })).data.rules;
    expect(unchecked).toMatchObject([{ readiness: null }]);
  });
});
