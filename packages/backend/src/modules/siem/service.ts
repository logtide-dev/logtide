import { Kysely, sql, Expression, SqlBool } from 'kysely';
import type { Database, Severity } from '../../database/types';
import { readAttack, techniqueFilter } from './attack/read.js';
import type { PackCategory } from '@logtide/shared';
import type {
  DetectionEvent,
  CreateDetectionEventInput,
  Incident,
  CreateIncidentInput,
  UpdateIncidentInput,
  IncidentFilters,
  IncidentComment,
  CreateIncidentCommentInput,
  IncidentHistoryEntry,
  IpReputationData,
  GeoIpData,
} from './types';
import { incidentNotificationQueue } from '../../queue/jobs/incident-notification.js';
import type { EnrichmentService } from './enrichment-service.js';
import { mapIncidentRow } from '../incidents/mappers.js';
import { mapDetectionEvent } from './detection-mapper.js';
import { withRuleAuthors } from '../sigma/rule-authors.js';
import { EMPTY_ENTITY_CONTEXT, entitiesOf } from './grouping/entity.js';
import { groupingKey } from './grouping/key.js';
import { entityColumns } from './grouping/record.js';
import { sourceColumns, sourceId, type DetectionSource } from './detection-source.js';

export class SiemService {
  constructor(private db: Kysely<Database>) {}

  // ==========================================================================
  // DETECTION EVENTS
  // ==========================================================================

  /**
   * Stores one detection, `pending` for the grouping job. The Sigma job stores
   * its own in bulk (grouping/record.ts).
   */
  async createDetectionEvent(
    input: CreateDetectionEventInput
  ): Promise<DetectionEvent> {
    const found = entitiesOf(
      { service: input.service, message: input.logMessage, metadata: input.matchedFields ?? undefined },
      EMPTY_ENTITY_CONTEXT
    );
    const counts = (input.category ?? 'security') === 'security' && input.groupingState !== 'apart';
    const source: DetectionSource = input.detectorId
      ? { kind: 'detector', detectorId: input.detectorId }
      : input.externalRuleId
        ? { kind: 'external', externalRuleId: input.externalRuleId }
        : { kind: 'sigma', ruleId: input.sigmaRuleId! };
    const result = await this.db
      .insertInto('detection_events')
      .values({
        ...entityColumns(found),
        grouping_state: counts ? 'pending' : 'apart',
        grouping_key: counts ? groupingKey(found.primary, sourceId(source)) : null,
        organization_id: input.organizationId,
        project_id: input.projectId ?? null,
        ...sourceColumns(source),
        log_id: input.logId,
        severity: input.severity,
        rule_title: input.ruleTitle,
        rule_description: input.ruleDescription ?? null,
        mitre_tactics: input.mitreTactics ?? null,
        mitre_techniques: input.mitreTechniques ?? null,
        service: input.service,
        log_level: input.logLevel,
        log_message: input.logMessage,
        trace_id: input.traceId ?? null,
        matched_fields: input.matchedFields ?? null,
        category: input.category ?? 'security',
        time: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    return mapDetectionEvent(result);
  }

  /**
   * Get detection events for an organization (with filters)
   *
   * PERFORMANCE: Uses default 7-day time filter to avoid full table scan.
   */
  async getDetectionEvents(filters: {
    organizationId: string;
    projectId?: string | null;
    severity?: string[];
    category?: string | string[];
    startTime?: Date;
    endTime?: Date;
    /** What `techniqueFilter` gives: sub-techniques and old identifiers too. */
    techniques?: string[];
    limit?: number;
    offset?: number;
  }): Promise<DetectionEvent[]> {
    // Default to last 7 days to avoid full table scan
    const effectiveStartTime = filters.startTime || new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    let query = this.db
      .selectFrom('detection_events')
      .selectAll()
      .where('organization_id', '=', filters.organizationId)
      .where('time', '>=', effectiveStartTime);

    if (filters.techniques) {
      query = query.where(sql<boolean>`mitre_techniques && ${filters.techniques}::text[]`);
    }

    if (filters.category) {
      if (Array.isArray(filters.category)) {
        query = query.where('category', 'in', filters.category as PackCategory[]);
      } else {
        query = query.where('category', '=', filters.category as PackCategory);
      }
    }

    if (filters.projectId) {
      query = query.where('project_id', '=', filters.projectId);
    }

    if (filters.severity && filters.severity.length > 0) {
      query = query.where('severity', 'in', filters.severity as Severity[]);
    }

    if (filters.endTime) {
      query = query.where('time', '<=', filters.endTime);
    }

    query = query
      .orderBy('time', 'desc')
      .limit(filters.limit ?? 100)
      .offset(filters.offset ?? 0);

    const results = await query.execute();
    return results.map(mapDetectionEvent);
  }

  // ==========================================================================
  // INCIDENTS
  // ==========================================================================

  /**
   * Create a new incident (manually or via auto-grouping), with its `created`
   * history row. `createdBy` is the user who created it by hand, if any.
   */
  async createIncident(input: CreateIncidentInput, createdBy?: string): Promise<Incident> {
    const result = await this.db.transaction().execute(async (trx) => {
      const row = await trx
        .insertInto('incidents')
        .values({
          organization_id: input.organizationId,
          project_id: input.projectId ?? null,
          title: input.title,
          description: input.description ?? null,
          severity: input.severity,
          status: input.status ?? 'open',
          assignee_id: input.assigneeId ?? null,
          trace_id: input.traceId ?? null,
          time_window_start: input.timeWindowStart ?? null,
          time_window_end: input.timeWindowEnd ?? null,
          affected_services: input.affectedServices ?? null,
          mitre_tactics: input.mitreTactics ?? null,
          mitre_techniques: input.mitreTechniques ?? null,
          source: input.source ?? 'sigma',
          monitor_id: input.monitorId ?? null,
          ...(input.timeWindowEnd && { last_event_at: input.timeWindowEnd }),
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      await trx
        .insertInto('incident_history')
        .values({
          incident_id: row.id,
          user_id: createdBy ?? null,
          action: 'created',
          field_name: null,
          old_value: null,
          new_value: null,
          metadata: null,
        })
        .execute();

      return row;
    });

    const incident = this.mapIncident(result);

    // Queue notification for new incident (async, don't wait)
    incidentNotificationQueue.add('new-incident', {
      incidentId: incident.id,
      organizationId: incident.organizationId,
      title: incident.title,
      description: incident.description,
      severity: incident.severity,
      affectedServices: incident.affectedServices,
    }).catch((err) => {
      console.error('[SiemService] Failed to queue incident notification:', err);
    });

    return incident;
  }

  /**
   * Get incident by ID
   */
  async getIncident(
    incidentId: string,
    organizationId: string
  ): Promise<Incident | null> {
    const result = await this.db
      .selectFrom('incidents')
      .selectAll()
      .where('id', '=', incidentId)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();

    return result ? this.mapIncident(result) : null;
  }

  /**
   * List incidents with filters
   */
  async listIncidents(filters: IncidentFilters): Promise<{ incidents: Incident[]; total: number }> {
    let baseQuery = this.db
      .selectFrom('incidents')
      .where('organization_id', '=', filters.organizationId);

    if (filters.projectId !== undefined) {
      baseQuery = baseQuery.where('project_id', '=', filters.projectId);
    }

    if (filters.status) {
      if (Array.isArray(filters.status)) {
        baseQuery = baseQuery.where('status', 'in', filters.status);
      } else {
        baseQuery = baseQuery.where('status', '=', filters.status);
      }
    }

    if (filters.severity) {
      if (Array.isArray(filters.severity)) {
        baseQuery = baseQuery.where('severity', 'in', filters.severity);
      } else {
        baseQuery = baseQuery.where('severity', '=', filters.severity);
      }
    }

    if (filters.assigneeId !== undefined) {
      baseQuery = baseQuery.where('assignee_id', '=', filters.assigneeId);
    }

    // Filter by service (check if service is in affected_services array)
    if (filters.service) {
      baseQuery = baseQuery.where(
        sql<boolean>`${filters.service} = ANY(affected_services)` as Expression<SqlBool>
      );
    }

    // Filter by MITRE technique (check if technique is in mitre_techniques array)
    if (filters.technique) {
      baseQuery = baseQuery.where(
        sql<boolean>`mitre_techniques && ${techniqueFilter(filters.technique)}::text[]` as Expression<SqlBool>
      );
    }

    // Run data query and count query in parallel
    const [results, countResult] = await Promise.all([
      baseQuery
        .selectAll()
        .orderBy('created_at', 'desc')
        .limit(filters.limit ?? 50)
        .offset(filters.offset ?? 0)
        .execute(),
      baseQuery
        .select(sql<number>`count(*)::int`.as('count'))
        .executeTakeFirstOrThrow(),
    ]);

    return {
      incidents: results.map(this.mapIncident),
      total: countResult.count,
    };
  }

  /**
   * Update incident
   */
  async updateIncident(
    incidentId: string,
    organizationId: string,
    updates: UpdateIncidentInput
  ): Promise<Incident> {
    const result = await this.db
      .updateTable('incidents')
      .set({
        ...(updates.title !== undefined && { title: updates.title }),
        ...(updates.description !== undefined && {
          description: updates.description,
        }),
        ...(updates.severity !== undefined && { severity: updates.severity }),
        ...(updates.status !== undefined && { status: updates.status }),
        ...(updates.assigneeId !== undefined && {
          assignee_id: updates.assigneeId,
        }),
      })
      .where('id', '=', incidentId)
      .where('organization_id', '=', organizationId)
      .returningAll()
      .executeTakeFirstOrThrow();

    return this.mapIncident(result);
  }

  /** Newest detections of an incident; an incident can hold hundreds of thousands. */
  async getIncidentDetections(incidentId: string, organizationId: string, limit = 1_000): Promise<DetectionEvent[]> {
    const results = await this.db
      .selectFrom('detection_events')
      .selectAll()
      .where('incident_id', '=', incidentId)
      .where('organization_id', '=', organizationId)
      .orderBy('time', 'desc')
      .limit(limit)
      .execute();

    return withRuleAuthors(organizationId, results.map(mapDetectionEvent));
  }

  /**
   * Enrich incident with IP reputation and GeoIP data from linked detection events.
   * Extracts all public IPs from detection events and performs batch enrichment.
   * Gracefully handles errors - enrichment failure does not affect incident.
   */
  async enrichIncidentIpData(
    incidentId: string,
    enrichmentService: EnrichmentService,
    organizationId: string
  ): Promise<void> {
    try {
      console.log(`[SiemService] Enriching incident ${incidentId} with IP data`);

      // 1. Get all detection events for this incident
      const detections = await this.getIncidentDetections(incidentId, organizationId);

      if (detections.length === 0) {
        console.log(`[SiemService] No detection events found for incident ${incidentId}`);
        return;
      }

      // 2. Extract all IPs from log messages and matched fields
      const allIps = new Set<string>();

      for (const detection of detections) {
        // Extract from log message
        const ipsFromMessage = enrichmentService.extractIpAddresses(detection.logMessage);
        ipsFromMessage.forEach((ip) => allIps.add(ip));

        for (const entity of detection.entities ?? []) {
          if (entity.isPublicIp && !entity.value.startsWith('[')) allIps.add(entity.value);
        }

        // Extract from matched fields (JSONB object)
        if (detection.matchedFields) {
          const matchedFieldsStr = JSON.stringify(detection.matchedFields);
          const ipsFromFields = enrichmentService.extractIpAddresses(matchedFieldsStr);
          ipsFromFields.forEach((ip) => allIps.add(ip));
        }
      }

      const uniqueIps = Array.from(allIps);

      if (uniqueIps.length === 0) {
        console.log(`[SiemService] No IPs found in detection events for incident ${incidentId}`);
        return;
      }

      console.log(`[SiemService] Found ${uniqueIps.length} unique IPs to enrich`);

      // 3. Batch enrich all IPs
      const reputationData = enrichmentService.checkIpReputationBatch(uniqueIps);
      const geoData = enrichmentService.getGeoIpDataBatch(uniqueIps);

      // 4. Filter out null results and build records
      const ipReputationRecord: Record<string, IpReputationData> = {};
      const geoDataRecord: Record<string, GeoIpData> = {};

      for (const ip of uniqueIps) {
        if (reputationData[ip]) {
          ipReputationRecord[ip] = reputationData[ip]!;
        }
        if (geoData[ip]) {
          geoDataRecord[ip] = geoData[ip]!;
        }
      }

      // 5. Update incident with enrichment data (only if we have data)
      const hasReputation = Object.keys(ipReputationRecord).length > 0;
      const hasGeo = Object.keys(geoDataRecord).length > 0;

      if (!hasReputation && !hasGeo) {
        console.log(`[SiemService] No enrichment data available for IPs in incident ${incidentId}`);
        return;
      }

      await this.db
        .updateTable('incidents')
        .set({
          ...(hasReputation && {
            ip_reputation: sql`coalesce(ip_reputation, '{}'::jsonb) || ${JSON.stringify(ipReputationRecord)}::jsonb` as never,
          }),
          ...(hasGeo && {
            geo_data: sql`coalesce(geo_data, '{}'::jsonb) || ${JSON.stringify(geoDataRecord)}::jsonb` as never,
          }),
        })
        .where('id', '=', incidentId)
        .where('organization_id', '=', organizationId)
        .execute();

      console.log(
        `[SiemService] Enriched incident ${incidentId}: ${Object.keys(ipReputationRecord).length} IPs with reputation, ${Object.keys(geoDataRecord).length} IPs with geo data`
      );
    } catch (error) {
      // Log error but don't throw - enrichment failure shouldn't break incident creation
      console.error(`[SiemService] Failed to enrich incident ${incidentId}:`, error);
    }
  }

  // ==========================================================================
  // INCIDENT COMMENTS
  // ==========================================================================

  /**
   * Add a comment to an incident
   */
  async addComment(
    input: CreateIncidentCommentInput
  ): Promise<IncidentComment> {
    const result = await this.db
      .insertInto('incident_comments')
      .values({
        incident_id: input.incidentId,
        user_id: input.userId,
        comment: input.comment,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    return this.mapIncidentComment(result);
  }

  /**
   * Get comments for an incident (with user details)
   */
  async getIncidentComments(
    incidentId: string
  ): Promise<IncidentComment[]> {
    const results = await this.db
      .selectFrom('incident_comments')
      // Left: the comment of a deleted account stays, without an author.
      .leftJoin('users', 'users.id', 'incident_comments.user_id')
      .select([
        'incident_comments.id',
        'incident_comments.incident_id',
        'incident_comments.user_id',
        'incident_comments.comment',
        'incident_comments.edited',
        'incident_comments.edited_at',
        'incident_comments.created_at',
        'users.name as userName',
        'users.email as userEmail',
      ])
      .where('incident_comments.incident_id', '=', incidentId)
      .orderBy('incident_comments.created_at', 'asc')
      .execute();

    return results.map((row) => ({
      id: row.id,
      incidentId: row.incident_id,
      userId: row.user_id,
      comment: row.comment,
      edited: row.edited,
      editedAt: row.edited_at,
      createdAt: row.created_at,
      userName: row.userName,
      userEmail: row.userEmail,
    }));
  }

  // ==========================================================================
  // INCIDENT HISTORY
  // ==========================================================================

  /**
   * Get history for an incident (with user details)
   */
  async getIncidentHistory(
    incidentId: string
  ): Promise<IncidentHistoryEntry[]> {
    const results = await this.db
      .selectFrom('incident_history')
      .leftJoin('users', 'users.id', 'incident_history.user_id')
      .select([
        'incident_history.id',
        'incident_history.incident_id',
        'incident_history.user_id',
        'incident_history.action',
        'incident_history.field_name',
        'incident_history.old_value',
        'incident_history.new_value',
        'incident_history.metadata',
        'incident_history.created_at',
        'users.name as userName',
        'users.email as userEmail',
      ])
      .where('incident_history.incident_id', '=', incidentId)
      .orderBy('incident_history.created_at', 'desc')
      .execute();

    return results.map((row) => ({
      id: row.id,
      incidentId: row.incident_id,
      userId: row.user_id,
      action: row.action,
      fieldName: row.field_name,
      oldValue: row.old_value,
      newValue: row.new_value,
      metadata: row.metadata as Record<string, unknown> | null,
      createdAt: row.created_at,
      userName: row.userName ?? undefined,
      userEmail: row.userEmail ?? undefined,
    }));
  }

  // ==========================================================================
  // MAPPERS
  // ==========================================================================

  private mapIncident(row: any): Incident {
    return mapIncidentRow(row);
  }

  private mapIncidentComment(row: any): IncidentComment {
    return {
      id: row.id,
      incidentId: row.incident_id,
      userId: row.user_id,
      comment: row.comment,
      edited: row.edited,
      editedAt: row.edited_at,
      createdAt: row.created_at,
    };
  }
}
