/** ATT&CK coverage and the evidence for compliance work. */
import { z } from 'zod';
import {
  ATTACK_TACTICS,
  COMPLIANCE_FRAMEWORKS,
  canonicalTechniqueId,
  type ComplianceFrameworkId,
  type CoverageRuleInfo,
  type CoverageState,
} from '@logtide/shared';
import type { RequestContext } from '@logtide/shared/context';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getComplianceReport } from '../../compliance/service.js';
import { detectionPacksService } from '../../detection-packs/service.js';
import { COVERAGE_NOTE } from '../../siem/attack/coverage.js';
import { getCoverage } from '../../siem/attack/coverage-service.js';
import { findSources } from '../../siem/detection-source-lookup.js';
import { resolveWindow } from '../../siem/time-window.js';
import { listSuggestions } from '../../sigma/logsource/suggestion-service.js';
import { McpToolError, pickReach, requireScope, type McpAccessContext } from '../access-context.js';
import { UNTRUSTED_TEXT, inOrganization, inProject, organizationIdArg, runTool } from '../output.js';
import {
  COVERAGE_STATE_MEANING,
  MAX_TECHNIQUE_RULES,
  coverageByTactic,
  coverageSteps,
  viewControl,
  viewCoverageRule,
  viewTechnique,
} from '../views/coverage.js';
import { isRowReachable } from '../views/security.js';
import { resolveActor } from '../write.js';
import { projectIdArg } from './logs.js';
import { limitArg, offsetArg } from './security.js';

const TACTICS = ATTACK_TACTICS.map((t) => t.key) as [string, ...string[]];
const FRAMEWORKS = COMPLIANCE_FRAMEWORKS.map((f) => f.id) as [ComplianceFrameworkId, ...ComplianceFrameworkId[]];
const STATE_ORDER: CoverageState[] = ['limited', 'available', 'not_covered', 'covered'];
const MAX_SUGGESTIONS = 10;

const REACH = ' Without projectId: the whole organization, for a credential that reaches every project.';
const periodArg = z.enum(['24h', '7d', '30d']).default('30d').describe('Window of the detections counted, ending now.');
const scopeArgs = { projectId: projectIdArg, organizationId: organizationIdArg };

export function registerCoverageTools(server: McpServer, ctx: McpAccessContext, base: RequestContext): void {
  if (!ctx.scopes.has('security')) return;
  const annotations = { readOnlyHint: true };

  type Reach = ReturnType<typeof pickReach>;
  const inReach = <T>(reach: Reach, work: () => Promise<T>): Promise<T> =>
    reach.projectId
      ? inProject(base, { id: reach.projectId, organizationId: reach.organizationId }, work)
      : inOrganization(base, reach.organizationId, work);

  /** Rules of the whole organization are named only to a credential that reaches all of it. */
  async function nameable<T extends { id: string }>(organizationId: string, rules: T[]): Promise<T[]> {
    if (ctx.fullOrganizations.has(organizationId)) return rules;
    const sources = await findSources(organizationId, rules.map((r) => r.id));
    return rules.filter((r) => {
      const source = sources.get(r.id);
      return source !== undefined && isRowReachable(ctx, { organizationId, projectId: source.projectId });
    });
  }

  const read = (reach: Reach, timeRange: '24h' | '7d' | '30d') =>
    getCoverage({ organizationId: reach.organizationId, projectId: reach.projectId, ...resolveWindow({ timeRange }) });

  server.registerTool(
    'get_attack_coverage',
    {
      description:
        'How much of MITRE ATT&CK the detection rules cover: totals and numbers for each tactic. With tactic: its techniques, those to work on first. ' +
        'Covered means a rule can match, never that somebody is protected. Next: get_coverage_next_steps, or get_attack_technique for the rules of one.' +
        REACH,
      inputSchema: {
        ...scopeArgs,
        tactic: z.enum(TACTICS).optional().describe('List the techniques of this tactic.'),
        state: z.enum(['covered', 'limited', 'available', 'not_covered']).optional().describe('With tactic: only techniques in this state.'),
        timeRange: periodArg,
        limit: limitArg,
        offset: offsetArg,
      },
      annotations,
    },
    (args) =>
      runTool('get_attack_coverage', async () => {
        requireScope(ctx, 'security');
        const reach = pickReach(ctx, args);
        const coverage = await inReach(reach, () => read(reach, args.timeRange));
        const head = {
          projectId: reach.projectId ?? null,
          note: COVERAGE_NOTE,
          states: COVERAGE_STATE_MEANING,
          from: coverage.from,
          to: coverage.to,
        };
        if (!args.tactic) {
          return { ...head, summary: coverage.summary, scope: coverage.scope, tactics: coverageByTactic(coverage.techniques) };
        }
        const found = coverage.techniques
          .filter((t) => t.tactics.includes(args.tactic!) && (!args.state || t.state === args.state))
          .sort((a, b) => STATE_ORDER.indexOf(a.state) - STATE_ORDER.indexOf(b.state) || (a.id < b.id ? -1 : 1));
        const page = found.slice(args.offset, args.offset + args.limit);
        return {
          ...head,
          tactic: args.tactic,
          total: found.length,
          hasMore: args.offset + page.length < found.length,
          techniques: page.map(viewTechnique),
        };
      }),
  );

  server.registerTool(
    'get_attack_technique',
    {
      description:
        'The coverage of one ATT&CK technique and its rules: state, whether each can match the logs that arrive, missing fields and exceptions. ' +
        'Next: get_sigma_rule, or set_sigma_rule_state to start a rule in test.' +
        REACH +
        UNTRUSTED_TEXT,
      inputSchema: {
        ...scopeArgs,
        technique: z.string().regex(/^T\d{4}(\.\d{3})?$/i, 'A technique id such as T1110 or T1110.001').describe('Technique id, such as T1110 or T1110.001.'),
        timeRange: periodArg,
      },
      annotations,
    },
    (args) =>
      runTool('get_attack_technique', async () => {
        requireScope(ctx, 'security');
        const reach = pickReach(ctx, args);
        const id = canonicalTechniqueId(args.technique.toUpperCase());
        return inReach(reach, async () => {
          const coverage = await read(reach, args.timeRange);
          const technique = coverage.techniques.flatMap((t) => [t, ...t.subtechniques]).find((t) => t.id === id);
          if (!technique) throw new McpToolError('This technique is not in ATT&CK, or the organization left it out of its coverage');
          const ids = new Set(technique.ruleIds);
          const rules = await nameable(reach.organizationId, coverage.rules.filter((r) => ids.has(r.id)));
          return {
            projectId: reach.projectId ?? null,
            note: COVERAGE_NOTE,
            technique: { ...viewTechnique(technique), tactics: technique.tactics },
            subtechniques: technique.subtechniques.map((s) => ({ id: s.id, name: s.name, state: s.state, rules: s.ruleCount })),
            rules: rules.slice(0, MAX_TECHNIQUE_RULES).map(viewCoverageRule),
            rulesTotal: rules.length,
            ...(rules.length < technique.ruleIds.length && {
              rulesNotShown: 'Rules of the whole organization are shown to a credential that reaches every project.',
            }),
          };
        });
      }),
  );

  server.registerTool(
    'get_coverage_next_steps',
    {
      description:
        'What could widen the ATT&CK coverage: rules in test or off that can match already, rules that wait for logs or fields, packs that are off, and services whose kind of log can be confirmed (owners and admins). ' +
        'Start with what reaches most techniques. Next: set_sigma_rule_state or enable_detection_pack, after a person agrees.' +
        REACH +
        UNTRUSTED_TEXT,
      inputSchema: scopeArgs,
      annotations,
    },
    (args) =>
      runTool('get_coverage_next_steps', async () => {
        requireScope(ctx, 'security');
        const reach = pickReach(ctx, args);
        const { organizationId, projectId } = reach;
        const full = ctx.fullOrganizations.has(organizationId);
        const isAdmin = (await resolveActor(ctx, organizationId)).role !== 'member';
        return inReach(reach, async () => {
          const [coverage, packs, sources] = await Promise.all([
            read(reach, '30d'),
            full ? detectionPacksService.listPacksWithStatus(organizationId) : null,
            // Reads the logs of the services, as on the page: only owners and admins may ask.
            isAdmin ? listSuggestions(organizationId, projectId) : null,
          ]);
          const rules: CoverageRuleInfo[] = await nameable(organizationId, coverage.rules);
          return {
            projectId: projectId ?? null,
            note: COVERAGE_NOTE,
            summary: coverage.summary,
            ...coverageSteps(coverage.techniques, rules),
            // Coverage counts the rules of security packs only.
            ...(packs && {
              packsOff: packs
                .filter((p) => !p.enabled && p.category === 'security')
                .map((p) => ({ id: p.id, name: p.name, rules: p.rules.length })),
            }),
            ...(sources && {
              logSourcesToConfirm: sources.suggestions
                .slice(0, MAX_SUGGESTIONS)
                .map((s) => ({ service: s.service, looksLike: s.targets })),
              logSourcesTotal: sources.suggestions.length,
              logSourcesComplete: sources.complete,
            }),
          };
        });
      }),
  );

  server.registerTool(
    'get_compliance_report',
    {
      description:
        'Evidence for one standard, article by article: which rules help, what they found in the period, what is missing. With article: its rules. ' +
        'It helps to collect evidence and is no judgement: always pass on the disclaimer, and never say that somebody complies.' +
        REACH +
        UNTRUSTED_TEXT,
      inputSchema: {
        ...scopeArgs,
        standard: z.enum(FRAMEWORKS),
        article: z.string().min(1).max(40).optional().describe('One article or control of the report, by its id, with its rules.'),
        timeRange: periodArg,
      },
      annotations,
    },
    (args) =>
      runTool('get_compliance_report', async () => {
        requireScope(ctx, 'security');
        const reach = pickReach(ctx, args);
        return inReach(reach, async () => {
          const report = await getComplianceReport({
            organizationId: reach.organizationId,
            projectId: reach.projectId,
            framework: args.standard,
            ...resolveWindow({ timeRange: args.timeRange }),
          });
          const head = {
            disclaimer: report.disclaimer,
            standard: report.name,
            projectId: reach.projectId ?? null,
            from: report.from,
            to: report.to,
            evidenceFrom: report.evidenceFrom,
          };
          if (args.article === undefined) {
            return {
              ...head,
              logRetentionDays: report.logRetentionDays,
              auditLogRetentionDays: report.auditRetentionDays,
              articles: report.controls.map(viewControl),
            };
          }
          const wanted = args.article.trim().toLowerCase();
          const control = report.controls.find((c) => c.id.toLowerCase() === wanted);
          if (!control) {
            throw new McpToolError(`No such article in this report. It has: ${report.controls.map((c) => c.id).join(', ')}`);
          }
          const rules = await nameable(reach.organizationId, control.rules.map((r) => ({ ...r, id: r.ruleId })));
          return {
            ...head,
            article: viewControl(control),
            rules: rules
              .slice(0, MAX_TECHNIQUE_RULES)
              .map((r) => ({ ruleId: r.ruleId, title: r.title, state: r.state, tag: r.status })),
            rulesTotal: rules.length,
          };
        });
      }),
  );
}
