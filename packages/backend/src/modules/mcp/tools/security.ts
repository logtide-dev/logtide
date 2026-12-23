import { z } from 'zod';
import { SIGMA_READINESS_STATES, SIGMA_RULE_STATES, type DetectionEvent, type IncidentListItem, type IncidentRiskAccount, type SigmaRuleDetail, type SigmaRuleState } from '@logtide/shared';
import type { RequestContext } from '@logtide/shared/context';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { incidentsService } from '../../incidents/service.js';
import { db } from '../../../database/connection.js';
import { SiemService } from '../../siem/service.js';
import { listDetections } from '../../siem/detections-query.js';
import { SiemDashboardService } from '../../siem/dashboard-service.js';
import { IncidentError } from '../../incidents/types.js';
import { historyForMembers, incidentsForMembers, PERSON_DETECTIONS_NOTE, withoutPersonIncidents } from '../../incidents/people.js';
import { setSigmaRuleStateChecked } from '../../sigma/rule-commands.js';
import { auditActionFor, stateForEnabled } from '../../sigma/rule-state.js';
import { SigmaRuleUnsupportedError } from '../../sigma/support-state.js';
import { getPackById } from '../../detection-packs/pack-definitions.js';
import { CapabilityError } from '../../../capabilities/errors.js';
import { ruleManagementService } from '../../sigma/rule-management-service.js';
import { readinessByRule } from '../../sigma/logsource/readiness.js';
import { riskAccounts } from '../../siem/risk/account.js';
import { userRiskIncidents } from '../../siem/risk/outgoing.js';
import { detectionPacksService, DetectionPackChannelsError } from '../../detection-packs/service.js';
import {
  McpToolError,
  assertItemReachable,
  pickOrganization,
  pickProject,
  reachableProjectIds,
  requireFullOrganization,
  requireScope,
  requireWrite,
  type McpAccessContext,
} from '../access-context.js';
import { checkWriteRate, credentialSeesPeople, recordMcpWrite, requireAdmin, requireUser, resolveActor } from '../write.js';
import { MAX_RANGE_MS, inOrganization, inProject, organizationIdArg, runTool } from '../output.js';
import {
  isRowReachable,
  viewDetection,
  viewDetectionPack,
  viewIncidentComment,
  viewIncidentDetail,
  viewIncidentHistory,
  viewIncidentSummary,
  viewSecurityOverview,
  viewSigmaRuleDetail,
  viewSigmaRuleSummary,
} from '../views/security.js';
import { fromArg, projectIdArg, toArg } from './logs.js';

const siemService = new SiemService(db);
const siemDashboardService = new SiemDashboardService(db);

const DEFAULT_DETECTION_WINDOW_MS = 24 * 60 * 60 * 1000;
const MATCH_PAGE_SIZE = 100;
const MATCH_MAX_PAGES = 5;

const severityArg = z.enum(['critical', 'high', 'medium', 'low', 'informational']);
export const limitArg = z.number().int().min(1).max(50).default(20).describe('Rows to return, 1 to 50.');
export const offsetArg = z.number().int().min(0).max(1000).default(0).describe('Rows to skip, for paging.');

/**
 * An incident this credential may read. The service is organization scoped, so
 * the organization comes from the arguments; the incident's project must then
 * be in the context (a project-less incident needs full reach of the
 * organization). Missing, other organization and out of reach answer the same.
 * Reused by other incident tools.
 */
export async function loadReachableIncident(
  ctx: McpAccessContext,
  id: string,
  organizationId?: string,
): Promise<IncidentListItem> {
  const orgId = pickOrganization(ctx, organizationId);
  const incident = await incidentsService.getItem(id, orgId);
  if (!incident) throw new McpToolError('Incident not found or not accessible');
  assertItemReachable(ctx, { organizationId: incident.organizationId, projectId: incident.projectId }, 'Incident');
  return incident;
}

/** Same for a Sigma rule; an organization-wide rule needs full reach. Reused by other Sigma tools. */
export async function loadReachableSigmaRule(
  ctx: McpAccessContext,
  id: string,
  organizationId?: string,
): Promise<SigmaRuleDetail> {
  const orgId = pickOrganization(ctx, organizationId);
  const rule = await ruleManagementService.getDetail(id, orgId);
  if (!rule) throw new McpToolError('Sigma rule not found or not accessible');
  assertItemReachable(ctx, { organizationId: rule.organizationId, projectId: rule.projectId }, 'Sigma rule');
  if (ctx.fullOrganizations.has(orgId) || !rule.projectId) return rule;
  // The detail looks at every project the rule runs in: here only at the one that is reachable.
  const readiness = await readinessByRule(orgId, { projectId: rule.projectId, ruleIds: [rule.id] });
  return { ...rule, readiness: readiness.get(rule.id) ?? null };
}

/**
 * Incidents (of the ids) that link detections of projects outside the context.
 * With full reach of the organization there are none by definition.
 */
async function crossProjectIncidents(
  ctx: McpAccessContext,
  base: RequestContext,
  organizationId: string,
  incidentIds: string[],
): Promise<Set<string>> {
  if (ctx.fullOrganizations.has(organizationId)) return new Set();
  const projectIds = [...reachableProjectIds(ctx, organizationId)];
  return inOrganization(base, organizationId, () =>
    incidentsService.findIncidentIdsWithForeignDetections(organizationId, incidentIds, projectIds),
  );
}

/** Whom a risk score opened these incidents for. Empty for members, as in the API; the role is read live. */
async function accountsFor(
  ctx: McpAccessContext,
  organizationId: string,
  incidents: IncidentListItem[],
): Promise<Map<string, IncidentRiskAccount>> {
  const ids = incidents.filter((i) => i.source === 'sigma').map((i) => i.id);
  if (ids.length === 0 || !(await credentialSeesPeople(ctx, organizationId))) return new Map();
  return riskAccounts(organizationId, ids);
}

/** Detections as this credential may read them: members are not told which ones a person's incident holds. */
export async function detectionsFor<T extends { incidentId: string | null }>(
  ctx: McpAccessContext,
  organizationId: string,
  detections: T[],
): Promise<T[]> {
  if (!detections.some((d) => d.incidentId) || (await credentialSeesPeople(ctx, organizationId))) return detections;
  return withoutPersonIncidents(organizationId, detections);
}

function detectionRange(from: string | undefined, to: string | undefined): { from: Date; to: Date } {
  const toDate = to ? new Date(to) : new Date();
  const fromDate = from ? new Date(from) : new Date(toDate.getTime() - DEFAULT_DETECTION_WINDOW_MS);
  if (fromDate.getTime() > toDate.getTime()) throw new McpToolError('from must be before to');
  if (toDate.getTime() - fromDate.getTime() > MAX_RANGE_MS) throw new McpToolError('Time range cannot exceed 31 days');
  return { from: fromDate, to: toDate };
}

export function registerSecurityTools(server: McpServer, ctx: McpAccessContext, base: RequestContext): void {
  if (!ctx.scopes.has('security')) return;
  registerSecurityWriteTools(server, ctx, base);

  server.registerTool(
    'list_incidents',
    {
      description:
        'List incidents (security, alert, uptime, hardware and manual), newest activity first. Each carries its TLP label (tlp): respect it. With projectId: that project. ' +
        'Without it: every reachable project of the organization, and project-less incidents too when the credential reaches every project.' +
        ' When an incident also links detections of projects this credential cannot read, its counts, MITRE fields, services, IP data, time window and description are hidden (crossProject is true).',
      inputSchema: {
        projectId: projectIdArg,
        organizationId: organizationIdArg,
        status: z.enum(['open', 'investigating', 'resolved', 'false_positive']).optional().describe('Only this status.'),
        severity: severityArg.optional().describe('Only this severity.'),
        source: z.enum(['sigma', 'alert', 'monitor', 'manual', 'hardware', 'external']).optional().describe('Only this source.'),
        limit: limitArg,
        offset: offsetArg,
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('list_incidents', async () => {
        requireScope(ctx, 'security');
        let organizationId: string;
        let projectIds: string[] | undefined;
        if (args.projectId !== undefined) {
          const project = pickProject(ctx, args.projectId);
          organizationId = project.organizationId;
          projectIds = [project.id];
        } else {
          organizationId = pickOrganization(ctx, args.organizationId);
          if (!ctx.fullOrganizations.has(organizationId)) {
            projectIds = [...reachableProjectIds(ctx, organizationId)];
          }
        }
        const result = await inOrganization(base, organizationId, () =>
          incidentsService.list({
            organizationId,
            projectIds,
            status: args.status ? [args.status] : undefined,
            severity: args.severity ? [args.severity] : undefined,
            source: args.source ? [args.source] : undefined,
            limit: args.limit,
            offset: args.offset,
          }),
        );
        const reachable = result.incidents.filter((i) => isRowReachable(ctx, i));
        const crossProject = await crossProjectIncidents(ctx, base, organizationId, reachable.map((i) => i.id));
        const accounts = await accountsFor(ctx, organizationId, reachable);
        return {
          total: result.total,
          incidents: reachable.map((i) => viewIncidentSummary(i, crossProject.has(i.id), accounts.get(i.id))),
        };
      }),
  );

  server.registerTool(
    'get_incident',
    {
      description:
        'One incident with its description, IP reputation and GeoIP of the attacker IPs, the newest comments and history, and the linked detections (only those in projects this credential reaches). ' +
        'Next: get_entity for the address or host behind it, get_sigma_rule or get_detector for what raised it, create_exception if it is harmless. ' +
        'Pass organizationId when the credential reaches several organizations.' +
        ' When an incident also links detections of projects this credential cannot read, its counts, MITRE fields, services, IP data, time window and description are hidden (crossProject is true).',
      inputSchema: {
        incidentId: z.string().uuid({ message: 'incidentId must be a UUID' }).describe('Incident id from list_incidents.'),
        organizationId: organizationIdArg,
        comments: z.number().int().min(0).max(50).default(10).describe('Newest comments to include, 0 to 50.'),
        history: z.number().int().min(0).max(50).default(10).describe('Newest history entries to include, 0 to 50.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('get_incident', async () => {
        requireScope(ctx, 'security');
        const incident = await loadReachableIncident(ctx, args.incidentId, args.organizationId);
        const organizationId = incident.organizationId;
        const seesPeople = await credentialSeesPeople(ctx, organizationId);
        const withheld = !seesPeople && (await userRiskIncidents(organizationId, [incident.id])).has(incident.id);
        const [comments, allHistory, detections] = await inOrganization(base, organizationId, () =>
          Promise.all([
            args.comments > 0 ? incidentsService.listComments(incident.id, organizationId) : Promise.resolve([]),
            args.history > 0 ? incidentsService.listHistory(incident.id, organizationId) : Promise.resolve([]),
            withheld ? { detections: [], total: incident.detectionCount } : listDetections(
              {
                organizationId,
                incidentId: incident.id,
                projectIds: ctx.fullOrganizations.has(organizationId)
                  ? undefined
                  : [...reachableProjectIds(ctx, organizationId)],
              },
              { limit: 20, offset: 0 },
            ),
          ]),
        );
        const history = seesPeople ? allHistory : await historyForMembers(organizationId, incident.id, allHistory ?? []);
        const crossProject = (await crossProjectIncidents(ctx, base, organizationId, [incident.id])).has(incident.id);
        return {
          incident: await viewIncidentFor(ctx, base, incident),
          comments: (comments ?? []).slice(-args.comments).map(viewIncidentComment),
          history: (history ?? []).slice(0, args.history).map((h) => viewIncidentHistory(h, crossProject)),
          detections: detections.detections.filter((d) => isRowReachable(ctx, d)).map(viewDetection),
          // Of all projects when withheld: not for a credential that does not reach them.
          detectionsTotal: withheld && crossProject ? null : detections.total,
          ...(withheld && { detectionsWithheld: PERSON_DETECTIONS_NOTE }),
        };
      }),
  );

  server.registerTool(
    'list_detections',
    {
      description:
        'List Sigma detections of one project, newest first. Without from/to the last 24 hours are searched; the range cannot exceed 31 days. ' +
        'Log messages and matched field values are shortened.',
      inputSchema: {
        projectId: projectIdArg,
        severity: severityArg.optional().describe('Only this severity.'),
        from: fromArg,
        to: toArg,
        limit: limitArg,
        offset: offsetArg,
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('list_detections', async () => {
        requireScope(ctx, 'security');
        const project = pickProject(ctx, args.projectId);
        const range = detectionRange(args.from, args.to);
        // Always with the project: without one the service returns the whole organization.
        const detections = await inProject(base, project, () =>
          siemService.getDetectionEvents({
            organizationId: project.organizationId,
            projectId: project.id,
            severity: args.severity ? [args.severity] : undefined,
            startTime: range.from,
            endTime: range.to,
            limit: args.limit,
            offset: args.offset,
          }),
        );
        const reachable = detections.filter((d) => isRowReachable(ctx, d));
        return { detections: (await detectionsFor(ctx, project.organizationId, reachable)).map(viewDetection) };
      }),
  );

  server.registerTool(
    'security_overview',
    {
      description:
        'Security numbers of one project: detections, incidents, severity split, top threats, affected services, MITRE techniques and a timeline.',
      inputSchema: {
        projectId: projectIdArg,
        timeRange: z.enum(['24h', '7d', '30d']).default('24h').describe('Window ending now.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('security_overview', async () => {
        requireScope(ctx, 'security');
        const project = pickProject(ctx, args.projectId);
        // Always with the project: without one the stats cover the whole organization.
        const stats = await inProject(base, project, () =>
          siemDashboardService.getDashboardStats({
            organizationId: project.organizationId,
            projectId: project.id,
            timeRange: args.timeRange,
          }),
        );
        return { projectId: project.id, timeRange: args.timeRange, ...viewSecurityOverview(stats) };
      }),
  );

  server.registerTool(
    'list_sigma_rules',
    {
      description:
        "List a project's own Sigma rules with hit counts of the last 7 days and readiness: whether the rule can match the logs that arrive, and which fields are missing. Organization-wide rules are included only when the credential reaches every project of the organization.",
      inputSchema: {
        projectId: projectIdArg,
        enabled: z.boolean().optional().describe('true: only rules in production, the ones that notify. false: all the others.'),
        state: z.enum(SIGMA_RULE_STATES).optional().describe('Only rules in this state.'),
        readiness: z.enum(SIGMA_READINESS_STATES).optional().describe('Only rules that can match the logs of the last 7 days (can_match), lack fields (missing_fields), have no logs to read (no_logs) and so on.'),
        search: z.string().max(100).optional().describe('Text in the title or description.'),
        severity: severityArg.optional().describe('Only this level.'),
        limit: limitArg,
        offset: offsetArg,
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('list_sigma_rules', async () => {
        requireScope(ctx, 'security');
        const project = pickProject(ctx, args.projectId);
        const withOrgWide = ctx.fullOrganizations.has(project.organizationId);
        const result = await inOrganization(base, project.organizationId, () =>
          ruleManagementService.list({
            organizationId: project.organizationId,
            projectId: project.id,
            excludeOrgWide: !withOrgWide,
            enabled: args.enabled,
            state: args.state ? [args.state] : undefined,
            readiness: args.readiness ? [args.readiness] : undefined,
            search: args.search,
            severity: args.severity ? [args.severity] : undefined,
            pageSize: args.limit,
            offset: args.offset,
          }),
        );
        const rules = result.rules.filter((r) => isRowReachable(ctx, r));
        return { total: result.total, rules: rules.map(viewSigmaRuleSummary) };
      }),
  );

  server.registerTool(
    'get_sigma_rule',
    {
      description:
        'One Sigma rule with its YAML, enabled state, readiness (can it match the logs that arrive, what is missing), hit count and recent matches (only matches in projects this credential reaches). ' +
        'Notification settings of the rule are never returned.',
      inputSchema: {
        ruleId: z.string().uuid({ message: 'ruleId must be a UUID' }).describe('Rule id from list_sigma_rules.'),
        organizationId: organizationIdArg,
        matches: z.number().int().min(0).max(20).default(5).describe('Recent matches to include, 0 to 20.'),
      },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('get_sigma_rule', async () => {
        requireScope(ctx, 'security');
        const rule = await loadReachableSigmaRule(ctx, args.ruleId, args.organizationId);
        const matches: DetectionEvent[] = [];
        if (args.matches > 0) {
          await inOrganization(base, rule.organizationId, async () => {
            // Matches of other projects are dropped, so page until enough reachable ones are found.
            for (let page = 0; page < MATCH_MAX_PAGES && matches.length < args.matches; page++) {
              const result = await ruleManagementService.listMatches({
                ruleId: rule.id,
                organizationId: rule.organizationId,
                limit: MATCH_PAGE_SIZE,
                offset: page * MATCH_PAGE_SIZE,
                days: 30,
              });
              for (const m of result.matches) {
                if (isRowReachable(ctx, m) && matches.length < args.matches) matches.push(m);
              }
              if (result.matches.length < MATCH_PAGE_SIZE) break;
            }
          });
        }
        return { rule: viewSigmaRuleDetail(rule), matches: (await detectionsFor(ctx, rule.organizationId, matches)).map(viewDetection) };
      }),
  );

  server.registerTool(
    'list_detection_packs',
    {
      description:
        'List the detection packs and whether each is enabled for the organization. Needs a credential that reaches every project of the organization.',
      inputSchema: { organizationId: organizationIdArg },
      annotations: { readOnlyHint: true },
    },
    (args) =>
      runTool('list_detection_packs', async () => {
        requireScope(ctx, 'security');
        const organizationId = pickOrganization(ctx, args.organizationId);
        requireFullOrganization(ctx, organizationId, 'Detection packs');
        const packs = await inOrganization(base, organizationId, () =>
          detectionPacksService.listPacksWithStatus(organizationId),
        );
        return { packs: packs.map(viewDetectionPack) };
      }),
  );
}

// ---------------------------------------------------------------------------
// Write tools (write scope `security`)
// ---------------------------------------------------------------------------

const incidentIdArg = z.string().uuid({ message: 'incidentId must be a UUID' }).describe('Incident id from list_incidents.');

const updateIncidentInput = z
  .object({
    incidentId: incidentIdArg,
    organizationId: organizationIdArg,
    status: z.enum(['open', 'investigating', 'resolved', 'false_positive']).optional().describe('New status. false_positive applies to security incidents only and keeps their rules silent for the same attacker for 24 hours.'),
    severity: severityArg.optional(),
    assigneeId: z.string().uuid({ message: 'assigneeId must be a UUID' }).nullable().optional().describe('User id from list_members, or null to unassign.'),
    title: z.string().min(1).max(500).optional().describe('Needs a credential that reaches every project when the incident links detections of other projects.'),
    description: z.string().max(10000).optional().describe('Same reach rule as title.'),
  })
  .strict();

const acknowledgeIncidentInput = z.object({ incidentId: incidentIdArg, organizationId: organizationIdArg }).strict();

const addIncidentCommentInput = z
  .object({
    incidentId: incidentIdArg,
    organizationId: organizationIdArg,
    comment: z.string().min(1).max(5000),
  })
  .strict();

const setSigmaRuleEnabledInput = z
  .object({
    ruleId: z.string().uuid({ message: 'ruleId must be a UUID' }).describe('Rule id from list_sigma_rules.'),
    organizationId: organizationIdArg,
    enabled: z.boolean(),
  })
  .strict();

const setSigmaRuleStateInput = z
  .object({
    ruleId: z.string().uuid({ message: 'ruleId must be a UUID' }).describe('Rule id from list_sigma_rules.'),
    organizationId: organizationIdArg,
    state: z.enum(SIGMA_RULE_STATES),
  })
  .strict();

const enableDetectionPackInput = z
  .object({
    organizationId: organizationIdArg,
    packId: z.string().min(1).max(100).describe('Pack id from list_detection_packs.'),
    channelIds: z.array(z.string().uuid()).max(50).optional().describe('Notification channel ids from list_notification_channels, linked to every generated rule.'),
    startInTest: z.boolean().optional().describe('Start the rules in test: they record detections apart and notify nobody.'),
  })
  .strict();

/** The view get_incident gives: redacted when the incident links detections this credential cannot read. */
async function viewIncidentFor(ctx: McpAccessContext, base: RequestContext, incident: IncidentListItem) {
  const crossProject = (await crossProjectIncidents(ctx, base, incident.organizationId, [incident.id])).has(incident.id);
  const accounts = await accountsFor(ctx, incident.organizationId, [incident]);
  const [shown] = (await credentialSeesPeople(ctx, incident.organizationId))
    ? [incident]
    : await incidentsForMembers(incident.organizationId, [incident]);
  return viewIncidentDetail(shown, crossProject, accounts.get(incident.id));
}

/** Service failures the agent can act on become normal tool failures. */
async function asSecurityToolError<T>(body: () => Promise<T>): Promise<T> {
  try {
    return await body();
  } catch (err) {
    if (err instanceof IncidentError || err instanceof CapabilityError || err instanceof SigmaRuleUnsupportedError) throw new McpToolError(err.message);
    throw err;
  }
}

function registerSecurityWriteTools(server: McpServer, ctx: McpAccessContext, base: RequestContext): void {
  if (!ctx.writeScopes.has('security')) return;
  const annotations = { readOnlyHint: false, destructiveHint: false };

  server.registerTool(
    'update_incident',
    {
      description:
        'Change an incident: status, severity, assignee (assigneeId from list_members, null unassigns), title or description. Only the fields you send change. ' +
        'The result hides aggregates when the incident links detections of projects this credential cannot read; ' +
        'title and description then need a credential that reaches every project.',
      inputSchema: updateIncidentInput,
      annotations,
    },
    (args) =>
      runTool('update_incident', async () => {
        requireWrite(ctx, 'security');
        const { incidentId, organizationId: organizationIdArgValue, ...patch } = args;
        const changed = Object.entries(patch).filter(([, v]) => v !== undefined).map(([k]) => k);
        if (changed.length === 0) throw new McpToolError('Send at least one field to change');
        const incident = await loadReachableIncident(ctx, incidentId, organizationIdArgValue);
        const organizationId = incident.organizationId;
        const crossProject = (await crossProjectIncidents(ctx, base, organizationId, [incident.id])).has(incident.id);
        if (crossProject && (patch.title !== undefined || patch.description !== undefined)) {
          throw new McpToolError('Editing title or description needs a credential that reaches every project of the organization');
        }
        const actor = await resolveActor(ctx, organizationId);
        checkWriteRate(ctx); // counts attempts, including ones refused below by the service

        // incident_history.user_id and incidents.acknowledged_by/resolved_by are nullable and update() takes null.
        const updated = await asSecurityToolError(() =>
          inOrganization(base, organizationId, () => incidentsService.update(incident.id, organizationId, patch, actor.userId)),
        );
        if (!updated) throw new McpToolError('Incident not found or not accessible');
        await recordMcpWrite(ctx, actor, {
          organizationId,
          action: patch.status ? 'incident.status_changed' : 'incident.updated',
          resourceType: 'incident',
          resourceId: incident.id,
          metadata: { updatedFields: changed },
        });
        return { incident: await viewIncidentFor(ctx, base, updated) };
      }),
  );

  server.registerTool(
    'acknowledge_incident',
    {
      description: 'Acknowledge an open incident (it moves to investigating). Already acknowledged incidents are returned unchanged. Personal access tokens only.',
      inputSchema: acknowledgeIncidentInput,
      annotations,
    },
    (args) =>
      runTool('acknowledge_incident', async () => {
        requireWrite(ctx, 'security');
        const incident = await loadReachableIncident(ctx, args.incidentId, args.organizationId);
        const organizationId = incident.organizationId;
        const actor = await resolveActor(ctx, organizationId);
        // acknowledge() takes a user id, not null.
        const userId = requireUser(actor, 'Acknowledging an incident');
        checkWriteRate(ctx);

        const row = await asSecurityToolError(() =>
          inOrganization(base, organizationId, () => incidentsService.acknowledge(incident.id, organizationId, userId)),
        );
        if (!row) throw new McpToolError('Incident not found or not accessible');
        // The service returns an already acknowledged incident unchanged: only a real change is audited.
        if (incident.status === 'open') {
          await recordMcpWrite(ctx, actor, {
            organizationId,
            action: 'incident.status_changed',
            resourceType: 'incident',
            resourceId: incident.id,
            metadata: { status: 'investigating', acknowledged: true },
          });
        }
        const fresh = await inOrganization(base, organizationId, () => incidentsService.getItem(incident.id, organizationId));
        if (!fresh) throw new McpToolError('Incident not found or not accessible');
        return { incident: await viewIncidentFor(ctx, base, fresh) };
      }),
  );

  server.registerTool(
    'add_incident_comment',
    {
      description: "Add a comment (1 to 5,000 characters) to an incident, under the token owner's name. Personal access tokens only.",
      inputSchema: addIncidentCommentInput,
      annotations,
    },
    (args) =>
      runTool('add_incident_comment', async () => {
        requireWrite(ctx, 'security');
        const incident = await loadReachableIncident(ctx, args.incidentId, args.organizationId);
        const organizationId = incident.organizationId;
        const actor = await resolveActor(ctx, organizationId);
        // incident_comments.user_id is NOT NULL.
        const userId = requireUser(actor, 'Commenting on an incident');
        checkWriteRate(ctx);

        const comment = await inOrganization(base, organizationId, () =>
          incidentsService.addComment({ incidentId: incident.id, organizationId, userId, comment: args.comment }),
        );
        if (!comment) throw new McpToolError('Incident not found or not accessible');
        await recordMcpWrite(ctx, actor, {
          organizationId,
          action: 'incident.commented',
          resourceType: 'incident',
          resourceId: incident.id,
          metadata: { commentId: comment.id, length: args.comment.length },
        });
        return { incidentId: incident.id, comment: viewIncidentComment(comment) };
      }),
  );

  async function changeRuleState(
    args: { ruleId: string; organizationId?: string; state: SigmaRuleState },
    what: string,
  ) {
    requireWrite(ctx, 'security');
    const rule = await loadReachableSigmaRule(ctx, args.ruleId, args.organizationId);
    const organizationId = rule.organizationId;
    const actor = await resolveActor(ctx, organizationId);
    requireAdmin(actor, what);
    // An override can make a rule run in projects this credential does not reach.
    const reachable = reachableProjectIds(ctx, organizationId);
    // For a credential of the whole organization the others are deleted projects.
    const everywhere = ctx.fullOrganizations.has(organizationId);
    if (!everywhere && rule.override?.projectIds?.some((id) => !reachable.has(id))) {
      throw new McpToolError('This rule also runs in projects this credential does not reach');
    }
    checkWriteRate(ctx);

    const moved = await asSecurityToolError(() =>
      inOrganization(base, organizationId, () =>
        setSigmaRuleStateChecked(rule.id, organizationId, args.state, actor.userId),
      ),
    );
    if (!moved) throw new McpToolError('Sigma rule not found or not accessible');
    await recordMcpWrite(ctx, actor, {
      organizationId,
      action: auditActionFor(moved.from, args.state),
      resourceType: 'sigma_rule',
      resourceId: rule.id,
      metadata: { enabled: args.state === 'production', state: args.state, from: moved.from },
    });
    const fresh = await inOrganization(base, organizationId, () => loadReachableSigmaRule(ctx, rule.id, organizationId));
    return { rule: viewSigmaRuleDetail(fresh) };
  }

  server.registerTool(
    'set_sigma_rule_enabled',
    {
      description:
        'Enable or disable a Sigma rule: enabled puts it in production, where it opens incidents and notifies, disabled turns it off. ' +
        'A rule in test or draft reads as not enabled; use set_sigma_rule_state for those. ' +
        'Enabling counts against the active rule limit of the plan. ' +
        'An organization-wide rule needs a credential that reaches every project.',
      inputSchema: setSigmaRuleEnabledInput,
      annotations,
    },
    (args) =>
      runTool('set_sigma_rule_enabled', () =>
        changeRuleState({ ...args, state: stateForEnabled(args.enabled) }, 'Enabling or disabling a Sigma rule'),
      ),
  );

  server.registerTool(
    'set_sigma_rule_state',
    {
      description:
        'Change the state of a Sigma rule. draft: being written, does not run. test: runs and records detections apart, opens no incident and notifies nobody. ' +
        'production: runs, opens incidents and notifies. off: does not run. ' +
        'Rules in test and in production count against the active rule limit of the plan. ' +
        'An organization-wide rule needs a credential that reaches every project.',
      inputSchema: setSigmaRuleStateInput,
      annotations,
    },
    (args) => runTool('set_sigma_rule_state', () => changeRuleState(args, 'Changing the state of a Sigma rule')),
  );

  server.registerTool(
    'enable_detection_pack',
    {
      description:
        'Enable a detection pack for the organization. This creates organization-wide Sigma rules (counted against the active rule limit). ' +
        'Needs a credential that reaches every project. Notification goes to channels only (channelIds); webhook URLs and email recipients cannot be set here. ' +
        'Packs can be disabled only from the LogTide UI. Disabling turns the generated rules off and keeps them, with their history and exceptions.',
      inputSchema: enableDetectionPackInput,
      annotations,
    },
    (args) =>
      runTool('enable_detection_pack', async () => {
        requireWrite(ctx, 'security');
        const organizationId = pickOrganization(ctx, args.organizationId);
        requireFullOrganization(ctx, organizationId, 'A detection pack');
        if (!getPackById(args.packId)) throw new McpToolError(`Detection pack not found: ${args.packId}`);
        const channelIds = args.channelIds ? [...new Set(args.channelIds)] : undefined;
        const actor = await resolveActor(ctx, organizationId);
        requireAdmin(actor, 'Enabling a detection pack');
        checkWriteRate(ctx);

        await asSecurityToolError(() =>
          inOrganization(base, organizationId, async () => {
            // enablePack overwrites custom_thresholds on an existing activation, so keep what a human configured.
            const activation = await detectionPacksService.getActivation(organizationId, args.packId);
            try {
              await detectionPacksService.enablePack(
                organizationId,
                args.packId,
                activation?.customThresholds ?? undefined,
                undefined,
                channelIds,
                { startInTest: args.startInTest, userId: actor.userId },
              );
            } catch (err) {
              // The service reports "already enabled" as a plain error.
              if (err instanceof DetectionPackChannelsError) throw new McpToolError(err.message);
              if (err instanceof Error && /already enabled|Pack not found/.test(err.message)) {
                throw new McpToolError(err.message);
              }
              throw err;
            }
          }),
        );
        await recordMcpWrite(ctx, actor, {
          organizationId,
          action: 'detectionpack.enabled',
          resourceType: 'detection_pack',
          resourceId: args.packId,
          metadata: { packId: args.packId, ...(channelIds ? { channelIds } : {}) },
        });
        const pack = await inOrganization(base, organizationId, () =>
          detectionPacksService.getPackWithStatus(organizationId, args.packId),
        );
        if (!pack) throw new McpToolError(`Detection pack not found: ${args.packId}`);
        return { pack: viewDetectionPack(pack) };
      }),
  );
}
