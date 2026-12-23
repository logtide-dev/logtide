import type { Selectable } from 'kysely';
import type { DetectionEvent } from '@logtide/shared';
import type { DetectionEventsTable } from '../../database/types.js';
import { readDetectionAttack } from './attack/read.js';
import { sourceIdOf, sourceOf } from './detection-source.js';

export function mapDetectionEvent(row: Selectable<DetectionEventsTable>): DetectionEvent {
  return {
    id: row.id,
    time: row.time,
    organizationId: row.organization_id,
    projectId: row.project_id,
    sigmaRuleId: row.sigma_rule_id,
    sourceKind: sourceOf(row).kind,
    ruleId: sourceIdOf(row),
    logId: row.log_id,
    severity: row.severity,
    ruleTitle: row.rule_title,
    ruleDescription: row.rule_description,
    ...readDetectionAttack(row.mitre_techniques, row.mitre_tactics),
    service: row.service,
    logLevel: row.log_level,
    logMessage: row.log_message,
    traceId: row.trace_id,
    matchedFields: row.matched_fields,
    incidentId: row.incident_id,
    category: row.category ?? 'security',
    logTime: row.log_time,
    entities: row.entities,
    primaryEntity:
      row.primary_entity_type && row.primary_entity_value !== null
        ? { type: row.primary_entity_type, value: row.primary_entity_value }
        : null,
  };
}
