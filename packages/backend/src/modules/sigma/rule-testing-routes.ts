import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { MAX_RULE_SAMPLES, PREVIEW_RANGES } from '@logtide/shared';
import { projectsService } from '../projects/service.js';
import { OrganizationsService } from '../organizations/service.js';
import { auditLogService } from '../audit-log/service.js';
import { sigmaExceptionsService } from './exceptions-service.js';
import { sigmahqClient } from './github-client.js';
import { SigmaParser } from './parser.js';
import {
  loadPreviewContexts,
  loadPreviewResolvers,
  loadPreviewTarget,
  PREVIEW_MAX_RUNNING,
  PREVIEW_WAIT_MS,
  previewRule,
  resolvePreviewProjectIds,
  type PreviewTarget,
} from './preview-service.js';
import {
  addSample,
  deleteSample,
  evaluateSamples,
  listSamples,
  maskSampleLog,
  parseSampleLog,
  RuleSampleError,
  trySamples,
  updateSample,
} from './rule-samples.js';
import { testSummaries } from './rule-test-summary.js';
import { getVersion, listVersions } from './rule-versions.js';
import { ruleManagementService } from './rule-management-service.js';
import { SigmaService } from './service.js';
import { checkRuleSupport } from './support-check.js';
import { SigmaRuleUnsupportedError } from './support-state.js';
import { NoTurn, Turns } from './turns.js';
import type { ParsedSigmaRule } from './types.js';
import { assertYamlWithinLimit, YamlTooLargeError } from './yaml.js';

const organizationsService = new OrganizationsService();
const sigmaService = new SigmaService();

const organizationId = z.string().guid();
const projectId = z.string().guid();
const orgOnly = z.object({ organizationId });
const ruleParams = z.object({ id: z.string().guid() });
const sampleParams = z.object({ id: z.string().guid(), sampleId: z.string().guid() });
const versionParams = z.object({ id: z.string().guid(), version: z.coerce.number().int().min(1) });

const pastedLog = z.union([z.string().min(1), z.record(z.string(), z.unknown())]);
const previewBody = z.object({
  organizationId,
  range: z.enum(PREVIEW_RANGES),
  yaml: z.string().min(1).optional(),
});
/** A rule that is not saved yet: its text, or its path in the SigmaHQ repository. */
const unsaved = {
  organizationId,
  yaml: z.string().min(1).optional(),
  sigmahqPath: z.string().max(500).regex(/^rules[\w./-]*\.ya?ml$/, 'Not a SigmaHQ rule').optional(),
  projectId: projectId.optional(),
};
const unsavedPreviewBody = z.object({ ...unsaved, range: z.enum(PREVIEW_RANGES) });
const unsavedTryBody = z.object({
  ...unsaved,
  samples: z.array(z.object({ log: pastedLog, projectId: projectId.optional() })).min(1).max(MAX_RULE_SAMPLES),
});
const sampleBody = z
  .object({
    organizationId,
    name: z.string().max(200).nullish(),
    shouldMatch: z.boolean(),
    log: pastedLog.optional(),
    logId: z.string().guid().optional(),
    projectId: projectId.optional(),
  })
  .refine((b) => (b.log === undefined) !== (b.logId === undefined), { message: 'Send either log or logId' });
const samplePatch = z.object({
  organizationId,
  name: z.string().max(200).nullish(),
  shouldMatch: z.boolean().optional(),
});
const runBody = z.object({ organizationId, yaml: z.string().min(1).optional() });
const summaryBody = z.object({ organizationId, ids: z.array(z.string().guid()).min(1).max(200) });

/** An answer other than 200 that ends the request. */
class Refused extends Error {
  constructor(readonly status: number, readonly body: Record<string, unknown>) {
    super(String(body.error));
  }
}

/** One preview at a time per organization, and few in the process: the others wait for their turn. */
const previews = new Turns(PREVIEW_MAX_RUNNING, PREVIEW_WAIT_MS);

async function onePreview<T>(organization: string, run: () => Promise<T>): Promise<T> {
  try {
    return await previews.run(organization, run);
  } catch (error) {
    if (!(error instanceof NoTurn)) throw error;
    throw new Refused(429, {
      error: error.reason === 'own'
        ? 'A preview is already running for this organization'
        : 'Other previews are running, try again in a moment',
    });
  }
}

function parseYaml(yaml: string): ParsedSigmaRule {
  try {
    assertYamlWithinLimit(yaml);
  } catch (error) {
    if (error instanceof YamlTooLargeError) throw new Refused(400, { error: error.message });
    throw error;
  }
  const parsed = SigmaParser.parse(yaml);
  if (!parsed.rule) throw new Refused(400, { error: 'Invalid rule', errors: parsed.errors });
  return parsed.rule;
}

function assertSupported(rule: ParsedSigmaRule): void {
  const support = checkRuleSupport(rule);
  if (support.supported) return;
  throw new Refused(400, {
    error: 'This rule is not supported',
    errors: support.problems.map((p) => p.message),
    problems: support.problems,
  });
}

async function unsavedRule(body: { yaml?: string; sigmahqPath?: string }): Promise<ParsedSigmaRule> {
  if ((body.yaml === undefined) === (body.sigmahqPath === undefined)) {
    throw new Refused(400, { error: 'Send either yaml or sigmahqPath' });
  }
  let text = body.yaml;
  if (text === undefined) {
    try {
      text = await sigmahqClient.fetchRule(body.sigmahqPath!);
    } catch (error) {
      console.error('[Sigma] Could not read a SigmaHQ rule to try it:', error);
      throw new Refused(502, { error: 'The rule could not be read from SigmaHQ' });
    }
  }
  return parseYaml(text);
}

async function ownProject(id: string | undefined, organization: string): Promise<string | null> {
  if (id === undefined) return null;
  if (!(await projectsService.projectBelongsToOrg(id, organization))) {
    throw new Refused(404, { error: 'Project not found' });
  }
  return id;
}

async function runPreview(
  organization: string,
  target: PreviewTarget,
  range: (typeof PREVIEW_RANGES)[number]
) {
  return onePreview(organization, async () => {
    const { rule } = target;
    const [projectIds, exceptions] = await Promise.all([
      resolvePreviewProjectIds(organization, target.projectId, target.projectScope),
      target.saved === false
        ? new Map()
        : sigmaExceptionsService.loadActiveForRules(organization, [rule.id], new Date()),
    ]);
    const active = exceptions.get(rule.id) ?? [];
    return previewRule({
      organizationId: organization,
      rule,
      projectIds,
      resolvers: await loadPreviewResolvers(organization, projectIds),
      ...(active.length > 0 && { contexts: await loadPreviewContexts(organization, projectIds) }),
      range,
      exceptions: active,
    });
  });
}

type Role = 'member' | 'admin';

/**
 * Trying a rule before trusting it: history preview, sample logs, what it did
 * in test, earlier versions. Registered inside sigmaRoutes, which authenticates.
 */
export async function ruleTestingRoutes(fastify: FastifyInstance) {
  /** Membership first, so that a stranger learns nothing about ids. */
  async function authorize(request: FastifyRequest, organization: string, role: Role): Promise<string> {
    const userId = (request as any).user.id as string;
    const found = await organizationsService.getMemberRole(organization, userId);
    if (!found) throw new Refused(403, { error: 'User is not a member of this organization' });
    if (role === 'admin' && found !== 'owner' && found !== 'admin') {
      throw new Refused(403, { error: 'Only organization owners and admins can change Sigma rules' });
    }
    return userId;
  }

  const handled =
    (handler: (request: FastifyRequest, reply: FastifyReply) => Promise<unknown>) =>
    async (request: FastifyRequest, reply: FastifyReply) => {
      try {
        return await handler(request, reply);
      } catch (error) {
        if (error instanceof Refused) return reply.code(error.status).send(error.body);
        if (error instanceof SigmaRuleUnsupportedError) {
          return reply.code(409).send({ error: error.message, problems: error.problems });
        }
        if (error instanceof RuleSampleError) return reply.code(error.statusCode).send({ error: error.message });
        throw error;
      }
    };

  async function ownRule(id: string, organization: string): Promise<PreviewTarget> {
    const target = await loadPreviewTarget(id, organization);
    if (!target) throw new Refused(404, { error: 'Sigma rule not found' });
    return target;
  }

  const slow = { config: { rateLimit: { max: 6, timeWindow: '1 minute' } } };
  const write = { config: { rateLimit: { max: 60, timeWindow: '1 minute' } } };

  // -------------------------------------------------------------------------
  // History preview
  // -------------------------------------------------------------------------

  fastify.post('/api/v1/sigma/rules/:id/preview', slow, handled(async (request) => {
    const { id } = ruleParams.parse(request.params);
    const body = previewBody.parse(request.body);
    await authorize(request, body.organizationId, 'member');
    const target = await ownRule(id, body.organizationId);
    // Keep the stored id so exceptions of this rule still apply.
    const rule = body.yaml === undefined ? target.rule : { ...parseYaml(body.yaml), id };
    assertSupported(rule);
    return runPreview(body.organizationId, { ...target, rule }, body.range);
  }));

  fastify.post('/api/v1/sigma/preview', slow, handled(async (request) => {
    const body = unsavedPreviewBody.parse(request.body);
    await authorize(request, body.organizationId, 'member');
    const project = await ownProject(body.projectId, body.organizationId);
    const rule = await unsavedRule(body);
    assertSupported(rule);
    return runPreview(body.organizationId, { rule, projectId: project, saved: false }, body.range);
  }));

  // -------------------------------------------------------------------------
  // Sample logs
  // -------------------------------------------------------------------------

  /** Tries a rule that is not saved on some logs. Nothing is stored. */
  // Twenty sample logs of 64 KB and the rule.
  fastify.post('/api/v1/sigma/samples/try', { ...write, bodyLimit: 4 * 1024 * 1024 }, handled(async (request) => {
    const body = unsavedTryBody.parse(request.body);
    await authorize(request, body.organizationId, 'member');
    const project = await ownProject(body.projectId, body.organizationId);
    const rule = await unsavedRule(body);
    assertSupported(rule);
    const samples = [];
    for (const sample of body.samples) {
      const own = (await ownProject(sample.projectId, body.organizationId)) ?? project;
      samples.push({
        projectId: own,
        log: await maskSampleLog(parseSampleLog(sample.log), body.organizationId, own),
      });
    }
    return { results: await evaluateSamples(body.organizationId, rule, samples) };
  }));

  fastify.get('/api/v1/sigma/rules/:id/samples', handled(async (request) => {
    const { id } = ruleParams.parse(request.params);
    const query = orgOnly.parse(request.query);
    await authorize(request, query.organizationId, 'member');
    await ownRule(id, query.organizationId);
    return { samples: await listSamples(id, query.organizationId), max: MAX_RULE_SAMPLES };
  }));

  fastify.post('/api/v1/sigma/rules/:id/samples', write, handled(async (request, reply) => {
    const { id } = ruleParams.parse(request.params);
    const { organizationId: organization, projectId: project, ...input } = sampleBody.parse(request.body);
    const userId = await authorize(request, organization, 'admin');
    const sample = await addSample({
      ...input,
      ruleId: id,
      organizationId: organization,
      userId,
      projectId: await ownProject(project, organization),
    });
    await auditSample(organization, id, 'added', sample.id);
    return reply.code(201).send({ sample });
  }));

  /** Tries the saved samples: on the rule as it is, or on edited text without storing anything. */
  fastify.post('/api/v1/sigma/rules/:id/samples/run', write, handled(async (request) => {
    const { id } = ruleParams.parse(request.params);
    const body = runBody.parse(request.body);
    await authorize(request, body.organizationId, 'member');
    await ownRule(id, body.organizationId);
    if (body.yaml === undefined) {
      await trySamples(id, body.organizationId);
      return { samples: await listSamples(id, body.organizationId) };
    }
    const rule = { ...parseYaml(body.yaml), id };
    assertSupported(rule);
    const [samples, exceptions] = await Promise.all([
      listSamples(id, body.organizationId),
      sigmaExceptionsService.loadActiveForRules(body.organizationId, [id], new Date()),
    ]);
    const outcomes = await evaluateSamples(body.organizationId, rule, samples, exceptions.get(id) ?? []);
    return {
      samples: samples.map((sample, i) => ({
        ...sample,
        lastMatched: outcomes[i].matched,
        lastError: outcomes[i].error,
        passed: outcomes[i].matched === sample.shouldMatch,
      })),
    };
  }));

  fastify.patch('/api/v1/sigma/rules/:id/samples/:sampleId', write, handled(async (request) => {
    const { id, sampleId } = sampleParams.parse(request.params);
    const { organizationId: organization, ...patch } = samplePatch.parse(request.body);
    await authorize(request, organization, 'admin');
    const sample = await updateSample(sampleId, id, organization, patch);
    if (!sample) throw new Refused(404, { error: 'Sample not found' });
    await auditSample(organization, id, 'changed', sampleId);
    return { sample };
  }));

  fastify.delete('/api/v1/sigma/rules/:id/samples/:sampleId', write, handled(async (request, reply) => {
    const { id, sampleId } = sampleParams.parse(request.params);
    const query = orgOnly.parse(request.query);
    await authorize(request, query.organizationId, 'admin');
    if (!(await deleteSample(sampleId, id, query.organizationId))) {
      throw new Refused(404, { error: 'Sample not found' });
    }
    await auditSample(query.organizationId, id, 'removed', sampleId);
    return reply.code(204).send();
  }));

  // -------------------------------------------------------------------------
  // What rules did in test
  // -------------------------------------------------------------------------

  fastify.get('/api/v1/sigma/rules/:id/test-summary', handled(async (request) => {
    const { id } = ruleParams.parse(request.params);
    const query = orgOnly.parse(request.query);
    await authorize(request, query.organizationId, 'member');
    const [summary] = await testSummaries(query.organizationId, [id]);
    if (!summary) throw new Refused(404, { error: 'Sigma rule not found' });
    return { summary };
  }));

  fastify.post('/api/v1/sigma/rules/test-summary', write, handled(async (request) => {
    const body = summaryBody.parse(request.body);
    await authorize(request, body.organizationId, 'member');
    return { summaries: await testSummaries(body.organizationId, body.ids) };
  }));

  // -------------------------------------------------------------------------
  // Versions
  // -------------------------------------------------------------------------

  fastify.get('/api/v1/sigma/rules/:id/versions', handled(async (request) => {
    const { id } = ruleParams.parse(request.params);
    const query = orgOnly.parse(request.query);
    await authorize(request, query.organizationId, 'member');
    await ownRule(id, query.organizationId);
    return { versions: await listVersions(id, query.organizationId) };
  }));

  fastify.get('/api/v1/sigma/rules/:id/versions/:version', handled(async (request) => {
    const { id, version } = versionParams.parse(request.params);
    const query = orgOnly.parse(request.query);
    await authorize(request, query.organizationId, 'member');
    const found = await getVersion(id, query.organizationId, version);
    if (!found) throw new Refused(404, { error: 'Version not found' });
    return { version: found };
  }));

  fastify.post('/api/v1/sigma/rules/:id/versions/:version/restore', write, handled(async (request) => {
    const { id, version } = versionParams.parse(request.params);
    const body = orgOnly.parse(request.body);
    const userId = await authorize(request, body.organizationId, 'admin');
    const current = await ruleManagementService.getDetail(id, body.organizationId);
    if (!current) throw new Refused(404, { error: 'Sigma rule not found' });
    if (!current.editable) {
      // The next synchronization, or the pack, would write over it.
      throw new Refused(409, { error: 'Only custom rules can be restored. Copy this rule to change it.' });
    }
    const found = await getVersion(id, body.organizationId, version);
    if (!found) throw new Refused(404, { error: 'Version not found' });
    const rule = parseYaml(found.yaml);
    await sigmaService.updateRuleDefinition(id, body.organizationId, rule, found.yaml, {
      userId,
      restoredFrom: version,
    });
    const samples = await trySamples(id, body.organizationId);
    await auditLogService.record({
      action: 'rule.updated',
      target: { type: 'sigma_rule', id },
      organizationId: body.organizationId,
      metadata: { yaml: true, restoredVersion: version },
    });
    return { rule: await ruleManagementService.getDetail(id, body.organizationId), samples };
  }));

  async function auditSample(
    organization: string,
    ruleId: string,
    sample: 'added' | 'changed' | 'removed',
    sampleId: string
  ): Promise<void> {
    await auditLogService.record({
      action: 'rule.updated',
      target: { type: 'sigma_rule', id: ruleId },
      organizationId: organization,
      metadata: { sample, sampleId },
    });
  }
}
