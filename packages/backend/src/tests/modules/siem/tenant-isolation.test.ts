/**
 * Tenant isolation tests for SIEM service
 * Verifies that addDetections and getIncidentDetections are scoped by organization_id
 */

import { describe, it, expect } from 'vitest';
import { db } from '../../../database/index.js';
import { SiemService } from '../../../modules/siem/service.js';
import { addDetections } from '../../../modules/siem/incident-actions.js';
import { createTestContext, createTestLog } from '../../helpers/factories.js';

const siemService = new SiemService(db);

async function createSigmaRule(organizationId: string, projectId: string) {
  return db
    .insertInto('sigma_rules')
    .values({
      organization_id: organizationId,
      project_id: projectId,
      title: 'Isolation Test Rule',
      logsource: JSON.stringify({}),
      detection: JSON.stringify({}),
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

describe('SiemService - tenant isolation', () => {
  // No beforeEach cleanup: isolation tests create their own orgs and verify
  // cross-org scoping without needing to clear shared tables. Other test files
  // in this module already perform full-table cleanups which would race with
  // the createTestContext() calls here if we did the same.


  it('addDetections refuses detections of another organization', async () => {
    const ctxA = await createTestContext();
    const ctxB = await createTestContext();

    const ruleA = await createSigmaRule(ctxA.organization.id, ctxA.project.id);
    const ruleB = await createSigmaRule(ctxB.organization.id, ctxB.project.id);

    const incidentA = await siemService.createIncident({
      organizationId: ctxA.organization.id,
      projectId: ctxA.project.id,
      title: 'Incident Org A',
      severity: 'high',
    });

    await siemService.createIncident({
      organizationId: ctxB.organization.id,
      projectId: ctxB.project.id,
      title: 'Incident Org B',
      severity: 'medium',
    });

    const logA = await createTestLog({ projectId: ctxA.project.id });
    const logB = await createTestLog({ projectId: ctxB.project.id });

    const eventA = await siemService.createDetectionEvent({
      organizationId: ctxA.organization.id,
      projectId: ctxA.project.id,
      sigmaRuleId: ruleA.id,
      logId: logA.id,
      severity: 'high',
      ruleTitle: 'Rule A',
      service: 'svc-a',
      logLevel: 'error',
      logMessage: 'Event A',
    });

    const eventB = await siemService.createDetectionEvent({
      organizationId: ctxB.organization.id,
      projectId: ctxB.project.id,
      sigmaRuleId: ruleB.id,
      logId: logB.id,
      severity: 'medium',
      ruleTitle: 'Rule B',
      service: 'svc-b',
      logLevel: 'warn',
      logMessage: 'Event B',
    });

    // Org A links its own event
    const orgA = ctxA.organization.id;
    expect(await addDetections(incidentA.id, { organizationId: orgA, detectionIds: [eventA.id] }, { userId: null })).toBe(1);

    // Org A tries to link org B's event, alone and next to one of its own.
    for (const detectionIds of [[eventB.id], [eventA.id, eventB.id]]) {
      await expect(addDetections(incidentA.id, { organizationId: orgA, detectionIds }, { userId: null })).rejects.toMatchObject({
        code: 'detections_not_found',
      });
    }
    // Org B cannot reach the incident of org A either.
    expect(
      await addDetections(incidentA.id, { organizationId: ctxB.organization.id, detectionIds: [eventB.id] }, { userId: null })
    ).toBeNull();

    // eventB should NOT be linked to incidentA (org B's event is untouched)
    const eventBRow = await db
      .selectFrom('detection_events')
      .select('incident_id')
      .where('id', '=', eventB.id)
      .executeTakeFirstOrThrow();

    expect(eventBRow.incident_id).toBeNull();
  });

  it('getIncidentDetections: only returns events for the given org', async () => {
    const ctxA = await createTestContext();
    const ctxB = await createTestContext();

    const ruleA = await createSigmaRule(ctxA.organization.id, ctxA.project.id);
    const ruleB = await createSigmaRule(ctxB.organization.id, ctxB.project.id);

    const incidentA = await siemService.createIncident({
      organizationId: ctxA.organization.id,
      projectId: ctxA.project.id,
      title: 'Shared Incident',
      severity: 'high',
    });

    const logA = await createTestLog({ projectId: ctxA.project.id });
    const logB = await createTestLog({ projectId: ctxB.project.id });

    const eventA = await siemService.createDetectionEvent({
      organizationId: ctxA.organization.id,
      projectId: ctxA.project.id,
      sigmaRuleId: ruleA.id,
      logId: logA.id,
      severity: 'high',
      ruleTitle: 'Rule A',
      service: 'svc-a',
      logLevel: 'error',
      logMessage: 'Org A detection',
    });

    // Manually insert org B event with same incident_id to simulate a hypothetical injection
    await db
      .updateTable('detection_events')
      .set({ incident_id: incidentA.id })
      .where('id', '=', eventA.id)
      .execute();

    // Org B creates an event and manually sets incident_id to incidentA (simulating injection)
    const eventBRow = await db
      .insertInto('detection_events')
      .values({
        organization_id: ctxB.organization.id,
        project_id: ctxB.project.id,
        sigma_rule_id: ruleB.id,
        log_id: logB.id,
        severity: 'medium',
        rule_title: 'Rule B',
        service: 'svc-b',
        log_level: 'warn',
        log_message: 'Org B detection',
        incident_id: incidentA.id, // manually injected
        time: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    // getIncidentDetections for org A must only return org A's events
    const detectionsForOrgA = await siemService.getIncidentDetections(incidentA.id, ctxA.organization.id);
    const ids = detectionsForOrgA.map((d) => d.id);

    expect(ids).toContain(eventA.id);
    expect(ids).not.toContain(eventBRow.id); // org B event must be excluded
  });
});
