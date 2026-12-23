/** Detectors, risk score of entities and exceptions. */
import { z } from 'zod';
import { EXCEPTION_DAYS, createExceptionSchema, isRestrictedTlp, outgoingView } from '@logtide/shared';
import type { RequestContext } from '@logtide/shared/context';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { CapabilityError } from '../../../capabilities/errors.js';
import { incidentsService } from '../../incidents/service.js';
import { entityForMembers } from '../../incidents/people.js';
import { listDetections } from '../../siem/detections-query.js';
import { auditTargetOf, findSources, type FoundSource } from '../../siem/detection-source-lookup.js';
import { decideAddress, listAddresses, removeAddress } from '../../siem/detectors/travel/analyst.js';
import { comparableIp } from '../../siem/detectors/travel/places.js';
import { listDetectors } from '../../siem/detectors/service.js';
import { DetectorError, type DetectorListItem } from '../../siem/detectors/types.js';
import { volumeStatus } from '../../siem/detectors/volume/status.js';
import { createExceptionChecked, estimateException, ignoresEverything } from '../../siem/exception-tools.js';
import { entityDetail, listEntities } from '../../siem/risk/entities.js';
import type { EntityType } from '../../siem/risk/types.js';
import { sigmaExceptionsService } from '../../sigma/exceptions-service.js';
import { trySamples } from '../../sigma/rule-samples.js';
import {
  McpToolError,
  assertItemReachable,
  pickOrganization,
  pickProject,
  reachableProjectIds,
  requireScope,
  requireWrite,
  type McpAccessContext,
} from '../access-context.js';
import { createConfirmCode, useConfirmCode } from '../confirm-code.js';
import { UNTRUSTED_TEXT, inOrganization, organizationIdArg, runTool } from '../output.js';
import {
  MAX_QUESTIONS,
  detectorLimits,
  viewAddressQuestion,
  viewDetector,
  viewEntityDetail,
  viewEntitySummary,
  viewEstimate,
  viewException,
  viewVolumeStatus,
} from '../views/detection.js';
import { cut, isRowReachable, viewDetection } from '../views/security.js';
import { checkWriteRate, recordMcpWrite, requireAdmin, requireUser, resolveActor } from '../write.js';
import { projectIdArg } from './logs.js';
import { detectionsFor, limitArg, loadReachableSigmaRule, offsetArg } from './security.js';

const ENTITY_TYPES = ['ip', 'host', 'user'] as const;
const FINDING_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
/** As many detections of an entity as its page reads. */
const SCORE_DETECTIONS = 1000;
const MAX_INCIDENTS = 10;

const PEOPLE_NOTE = 'Scores of user accounts are about people: only organization owners and admins see them.';

const detectorIdArg = z.string().uuid({ message: 'detectorId must be a UUID' }).describe('Detector id from list_detectors.');
const ruleIdArg = z
  .string()
  .uuid({ message: 'ruleId must be a UUID' })
  .describe('Id of a Sigma rule, a detector or a rule of an external tool: ruleId of a detection or of get_entity.');
// Postgres cannot compare a NUL.
const entityText = z
  .string()
  .min(1)
  .max(300)
  .refine((v) => !v.includes('\u0000'), { message: 'Invalid character' });

/** Missing, of another organization and out of reach answer the same. */
async function loadReachableDetector(
  ctx: McpAccessContext,
  id: string,
  organizationId: string | undefined,
): Promise<{ organizationId: string; detector: DetectorListItem }> {
  const orgId = pickOrganization(ctx, organizationId);
  const detector = (await listDetectors(orgId)).find((d) => d.id === id);
  if (!detector) throw new McpToolError('Detector not found or not accessible');
  assertItemReachable(ctx, { organizationId: orgId, projectId: detector.projectId }, 'Detector');
  return { organizationId: orgId, detector };
}

/** A Sigma rule, a detector or an external rule. */
async function loadReachableSource(ctx: McpAccessContext, id: string, organizationId: string): Promise<FoundSource> {
  const source = (await findSources(organizationId, [id])).get(id);
  if (!source) throw new McpToolError('Rule not found or not accessible');
  assertItemReachable(ctx, { organizationId, projectId: source.projectId }, 'Rule');
  return source;
}

/** Undefined when the credential reaches the whole organization. */
function projectFilter(ctx: McpAccessContext, organizationId: string): string[] | undefined {
  return ctx.fullOrganizations.has(organizationId) ? undefined : [...reachableProjectIds(ctx, organizationId)];
}

export function registerDetectionTools(server: McpServer, ctx: McpAccessContext, base: RequestContext): void {
  if (!ctx.scopes.has('security')) return;
  const readOnly = { readOnlyHint: true };

  server.registerTool(
    'list_detectors',
    {
      description:
        'List the detectors (impossible travel, log volume) with their state, what they watch and how many questions wait for an answer. ' +
        'Detectors of the whole organization need a credential that reaches every project. Next: get_detector.' +
        UNTRUSTED_TEXT,
      inputSchema: { organizationId: organizationIdArg },
      annotations: readOnly,
    },
    (args) =>
      runTool('list_detectors', async () => {
        requireScope(ctx, 'security');
        const organizationId = pickOrganization(ctx, args.organizationId);
        const reachable = reachableProjectIds(ctx, organizationId);
        const detectors = await inOrganization(base, organizationId, () => listDetectors(organizationId));
        const shown = detectors.filter((d) => isRowReachable(ctx, { organizationId, projectId: d.projectId }));
        return {
          total: shown.length,
          detectors: shown.map((d) => ({
            ...viewDetector(d, reachable),
            questionsWaiting: d.type === 'impossible_travel' ? Number(d.summary?.proposedAddresses ?? 0) : 0,
          })),
        };
      }),
  );

  server.registerTool(
    'get_detector',
    {
      description:
        'One detector: settings in words, what it cannot see, how each watched service is doing (log volume), its latest findings of the last 30 days ' +
        'and the questions about addresses that wait for an answer (impossible travel). Next: answer_detector_question, or create_exception with its id.' +
        UNTRUSTED_TEXT,
      inputSchema: {
        detectorId: detectorIdArg,
        organizationId: organizationIdArg,
        findings: z.number().int().min(0).max(20).default(5).describe('Latest findings to include, 0 to 20.'),
      },
      annotations: readOnly,
    },
    (args) =>
      runTool('get_detector', async () => {
        requireScope(ctx, 'security');
        const { organizationId, detector } = await loadReachableDetector(ctx, args.detectorId, args.organizationId);
        const reachable = reachableProjectIds(ctx, organizationId);
        const isTravel = detector.type === 'impossible_travel';
        return inOrganization(base, organizationId, async () => {
          const [found, addresses, volume] = await Promise.all([
            listDetections(
              {
                organizationId,
                ruleIds: [detector.id],
                projectIds: projectFilter(ctx, organizationId),
                // What it found in test is kept apart.
                test: detector.state === 'test',
                from: new Date(Date.now() - FINDING_DAYS * DAY_MS),
              },
              { limit: Math.max(1, args.findings), offset: 0 },
            ),
            isTravel ? listAddresses(organizationId, detector.id) : [],
            isTravel ? null : volumeStatus(organizationId, detector.id),
          ]);
          const waiting = addresses.filter((a) => a.status === 'pending');
          return {
            detector: viewDetector(detector, reachable),
            cannotSee: detectorLimits(detector),
            findings: (await detectionsFor(ctx, organizationId, found.detections.slice(0, args.findings))).map(viewDetection),
            findingsTotal: found.total,
            findingsAreFromTest: detector.state === 'test',
            ...(isTravel && {
              questions: (await detectionsFor(ctx, organizationId, waiting.slice(0, MAX_QUESTIONS))).map(viewAddressQuestion),
              questionsTotal: waiting.length,
              // Pairs of places of one person: answered in the app only.
              placesToConfirmInTheApp: Number(detector.summary?.proposedPlaces ?? 0),
            }),
            ...(volume && { status: viewVolumeStatus(volume, reachable) }),
          };
        });
      }),
  );

  server.registerTool(
    'list_entities',
    {
      description:
        'Addresses, hosts and user accounts by risk score, highest first: score, change in 24 hours, threshold and open incident. ' +
        `Use it to see who is behind the detections. ${PEOPLE_NOTE} Next: get_entity for why.` +
        UNTRUSTED_TEXT,
      inputSchema: {
        projectId: projectIdArg,
        organizationId: organizationIdArg,
        type: z.enum(ENTITY_TYPES).optional().describe('Only this type.'),
        search: entityText.optional().describe('Text in the address or name.'),
        includeExcluded: z.boolean().default(false).describe('Also those in a group whose score opens no incident.'),
        limit: limitArg,
        offset: offsetArg,
      },
      annotations: readOnly,
    },
    (args) =>
      runTool('list_entities', async () => {
        requireScope(ctx, 'security');
        const project = args.projectId === undefined ? null : pickProject(ctx, args.projectId);
        const organizationId = project?.organizationId ?? pickOrganization(ctx, args.organizationId);
        const seesPeople = (await resolveActor(ctx, organizationId)).role !== 'member';
        const types: EntityType[] = (args.type ? [args.type] : [...ENTITY_TYPES]).filter((t) => t !== 'user' || seesPeople);
        const result = await inOrganization(base, organizationId, () =>
          listEntities({
            organizationId,
            projectIds: project ? [project.id] : projectFilter(ctx, organizationId),
            types,
            search: args.search,
            includeExcluded: args.includeExcluded,
            limit: args.limit,
            offset: args.offset,
          }),
        );
        return {
          total: result.total,
          hasMore: args.offset + result.entities.length < result.total,
          entities: (await detectionsFor(ctx, organizationId, result.entities)).map(viewEntitySummary),
          ...(result.truncated && { olderDetectionsLeftOutBefore: result.readFrom }),
          // Said to every member alike, whether there are any or not.
          ...(!seesPeople && args.type !== 'ip' && args.type !== 'host' && { note: PEOPLE_NOTE }),
        };
      }),
  );

  server.registerTool(
    'get_entity',
    {
      description:
        'One address, host or user account and why its risk score is what it is: for each rule how many times, how many points, first and last. ' +
        `Also threshold, change in 24 hours and incidents. ${PEOPLE_NOTE} ` +
        'Next: get_incident, get_sigma_rule or get_detector with the ruleId, create_exception if it is harmless.' +
        UNTRUSTED_TEXT,
      inputSchema: {
        type: z.enum(ENTITY_TYPES),
        value: entityText.describe('The address or name, exactly as list_entities gives it.'),
        projectId: z
          .string()
          .uuid({ message: 'projectId must be a UUID' })
          .nullable()
          .optional()
          .describe('Project of the entity, as list_entities gives it. null for one without a project. Optional when the credential reaches one project.'),
        organizationId: organizationIdArg,
      },
      annotations: readOnly,
    },
    (args) =>
      runTool('get_entity', async () => {
        requireScope(ctx, 'security');
        let organizationId: string;
        let projectId: string | null = null;
        if (args.projectId === null) {
          organizationId = pickOrganization(ctx, args.organizationId);
          assertItemReachable(ctx, { organizationId, projectId: null }, 'Entity');
        } else {
          const project = pickProject(ctx, args.projectId);
          organizationId = project.organizationId;
          projectId = project.id;
        }
        const seesPeople = (await resolveActor(ctx, organizationId)).role !== 'member';
        // Before anything is read, so that the refusal says nothing about the account.
        if (args.type === 'user' && !seesPeople) {
          throw new McpToolError(PEOPLE_NOTE);
        }
        return inOrganization(base, organizationId, async () => {
          const found = await entityDetail({
            organizationId,
            projectId,
            entity: { type: args.type, value: args.value },
            limit: SCORE_DETECTIONS,
          });
          if (!found) throw new McpToolError('The risk score is off for this type of entity');
          const entity = seesPeople ? found : await entityForMembers(organizationId, found);
          const items = await Promise.all(
            entity.incidents.slice(0, MAX_INCIDENTS).map((i) => incidentsService.getItem(i.id, organizationId)),
          );
          return {
            entity: viewEntityDetail(entity),
            incidents: items
              .filter((i) => i !== null && i !== undefined)
              .filter((i) => isRowReachable(ctx, i))
              .map((i) => {
                const view = outgoingView(i, 'mcp');
                return {
                  id: i.id,
                  tlp: view.tlp,
                  ...(isRestrictedTlp(view.tlp) && { handling: 'Do not copy it into messages, tickets or other tools.' }),
                  title: view.title,
                  status: i.status,
                };
              }),
          };
        });
      }),
  );

  server.registerTool(
    'list_exceptions',
    {
      description:
        'What rules and detectors ignore: conditions, until when, who added it and why, and how many matches it held back. ' +
        'Long texts and lists of values are shortened. ' +
        'Use it when a rule is silent, or before create_exception.' +
        UNTRUSTED_TEXT,
      inputSchema: {
        ruleId: ruleIdArg.optional(),
        organizationId: organizationIdArg,
        state: z.enum(['active', 'expired', 'all']).default('active'),
        limit: limitArg,
        offset: offsetArg,
      },
      annotations: readOnly,
    },
    (args) =>
      runTool('list_exceptions', async () => {
        requireScope(ctx, 'security');
        const organizationId = pickOrganization(ctx, args.organizationId);
        if (args.ruleId) await loadReachableSource(ctx, args.ruleId, organizationId);
        const result = await inOrganization(base, organizationId, () =>
          sigmaExceptionsService.listAll(organizationId, {
            ruleId: args.ruleId,
            state: args.state === 'all' ? undefined : args.state,
            projectIds: projectFilter(ctx, organizationId),
            limit: args.limit,
            offset: args.offset,
          }),
        );
        return {
          total: result.total,
          hasMore: args.offset + result.exceptions.length < result.total,
          exceptions: result.exceptions.map((e) => viewException(e, { listed: true })),
        };
      }),
  );

  registerDetectionWriteTools(server, ctx, base);
}

// ---------------------------------------------------------------------------
// Write tools (write scope `security`)
// ---------------------------------------------------------------------------

const createExceptionInput = z
  .object({
    ruleId: ruleIdArg,
    organizationId: organizationIdArg,
    conditions: createExceptionSchema.shape.conditions.describe(
      'All must be met. field: a field of the log (service, message, a metadata path) or entity.ip, entity.host, entity.user for whom the detection is about. ' +
        'Prefer one exact address or service.',
    ),
    reason: z.string().trim().min(1).max(500).describe('Why this is harmless, for the people who read it later.'),
    expiresAt: createExceptionSchema.shape.expiresAt.describe(
      `End date, ISO 8601. Left out: ${EXCEPTION_DAYS} days from now. null: never ends, only if a person asked for that.`,
    ),
    confirm: z
      .string()
      .max(64)
      .optional()
      .describe('The confirm code of the first call, good once and for 15 minutes, sent only after a person has read what the exception would hold back and agreed. Without it nothing is saved.'),
  })
  .strict();

const answerDetectorQuestionInput = z
  .object({
    detectorId: detectorIdArg,
    organizationId: organizationIdArg,
    address: z.string().trim().min(2).max(60).describe('The address of the question, from get_detector.'),
    answer: z
      .enum(['office', 'vpn', 'attack', 'not_now'])
      .describe(
        'office: a real place, still compared. vpn: a VPN or proxy, its sign-ins are ignored from now on. ' +
          'attack: later findings with it are always serious. not_now: no decision, it is asked again at the next finding.',
      ),
  })
  .strict();

function registerDetectionWriteTools(server: McpServer, ctx: McpAccessContext, base: RequestContext): void {
  if (!ctx.writeScopes.has('security')) return;
  const annotations = { readOnlyHint: false, destructiveHint: false };

  server.registerTool(
    'create_exception',
    {
      description:
        'Make a rule or detector ignore what meets the conditions: no detection, no incident, no notice. Use it when a person has said a finding is harmless, ' +
        'as narrow as possible. Two calls. The first, without confirm, saves nothing: it returns how many detections of the last 30 days it would have held back. ' +
        'Show that to a person. After they agree, call again with the same arguments and the confirm code. One that would ignore everything is refused. ' +
        'Owners and admins, with a personal access token. It is removed in LogTide.' +
        UNTRUSTED_TEXT,
      inputSchema: createExceptionInput,
      annotations,
    },
    (args) =>
      runTool('create_exception', async () => {
        requireWrite(ctx, 'security');
        const organizationId = pickOrganization(ctx, args.organizationId);
        const source = await loadReachableSource(ctx, args.ruleId, organizationId);
        const actor = await resolveActor(ctx, organizationId);
        requireAdmin(actor, 'Adding an exception');
        const userId = requireUser(actor, 'Adding an exception');
        if (source.kind === 'sigma' && !ctx.fullOrganizations.has(organizationId)) {
          const rule = await loadReachableSigmaRule(ctx, args.ruleId, organizationId);
          const reachable = reachableProjectIds(ctx, organizationId);
          if (rule.override?.projectIds?.some((id) => !reachable.has(id))) {
            throw new McpToolError('This rule also runs in projects this credential does not reach');
          }
        }
        if (ignoresEverything(args.conditions)) {
          throw new McpToolError(
            'These conditions would ignore everything this rule finds. Name an address, a service or another exact value, or turn the rule off instead.',
          );
        }
        checkWriteRate(ctx);

        return inOrganization(base, organizationId, async () => {
          const shown = ['exception', organizationId, args.ruleId, args.conditions, args.reason, args.expiresAt ?? (args.expiresAt === null ? 'never' : 'default')];
          if (args.confirm === undefined || !(await useConfirmCode(args.confirm, userId, shown))) {
            const estimate = await estimateException(organizationId, args.ruleId, args.conditions);
            return {
              created: false,
              ...(args.confirm !== undefined && {
                reason: 'This code was used, is older than 15 minutes, or was given for another exception. Show this and ask again.',
              }),
              rule: cut(source.title, 200),
              wouldHaveHeldBack: viewEstimate(estimate),
              confirm: await createConfirmCode(userId, shown),
              next: 'Show a person the conditions and what they would have held back. If they agree, call create_exception with the same arguments and confirm.',
            };
          }
          let exception;
          try {
            exception = await createExceptionChecked({
              ruleId: args.ruleId,
              organizationId,
              conditions: args.conditions,
              reason: args.reason,
              expiresAt: args.expiresAt,
              userId,
            });
          } catch (err) {
            if (err instanceof CapabilityError) throw new McpToolError(err.message);
            throw err;
          }
          await recordMcpWrite(ctx, actor, {
            organizationId,
            action: 'rule.updated',
            resourceType: auditTargetOf(source.kind),
            resourceId: args.ruleId,
            metadata: { exception: 'added', exceptionId: exception.id },
          });
          await trySamples(args.ruleId, organizationId);
          return {
            created: true,
            exception: viewException({ ...exception, ruleTitle: source.title, projectId: source.projectId }),
          };
        });
      }),
  );

  server.registerTool(
    'answer_detector_question',
    {
      description:
        'Answer the question of an impossible travel detector about an address (questions of get_detector). Only a person knows the answer: ask them, never guess. ' +
        'Owners and admins, with a personal access token. Answers are changed in LogTide.',
      inputSchema: answerDetectorQuestionInput,
      annotations,
    },
    (args) =>
      runTool('answer_detector_question', async () => {
        requireWrite(ctx, 'security');
        const { organizationId, detector } = await loadReachableDetector(ctx, args.detectorId, args.organizationId);
        const actor = await resolveActor(ctx, organizationId);
        requireAdmin(actor, 'Answering a detector');
        const userId = requireUser(actor, 'Answering a detector');
        if (detector.type !== 'impossible_travel') throw new McpToolError('This detector asks no questions about addresses');
        checkWriteRate(ctx);

        return inOrganization(base, organizationId, async () => {
          const ip = comparableIp(args.address);
          const waiting = (await listAddresses(organizationId, detector.id)).filter((a) => a.status === 'pending');
          const question = waiting.find((a) => a.ip === ip);
          // A decision already made by a person is not changed from here.
          if (!question) throw new McpToolError('No question about this address is waiting for an answer');
          try {
            if (args.answer === 'not_now') await removeAddress(organizationId, detector.id, question.id);
            else await decideAddress(organizationId, detector.id, { ip: question.ip, status: args.answer }, userId);
          } catch (err) {
            if (err instanceof DetectorError) throw new McpToolError(err.message);
            throw err;
          }
          await recordMcpWrite(ctx, actor, {
            organizationId,
            action: 'detector.address_changed',
            resourceType: 'detector',
            resourceId: detector.id,
            metadata: { ip: question.ip, status: args.answer === 'not_now' ? 'removed' : args.answer },
          });
          return { detectorId: detector.id, address: question.ip, answer: args.answer, questionsLeft: waiting.length - 1 };
        });
      }),
  );
}
