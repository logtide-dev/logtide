/**
 * The detections an event of a receiver stands for (Wazuh): one rule of
 * external_rules per receiver and rule id, then the same storage and grouping
 * as the detections of Sigma rules.
 */
import { db } from '../../database/connection.js';
import type { LogEntry } from '../sigma/detection-engine.js';
import { afterGrouping } from '../siem/grouping/after.js';
import { groupDetections } from '../siem/grouping/group.js';
import { loadLogReader } from '../siem/grouping/reader.js';
import { recordDetections } from '../siem/grouping/record.js';
import type { WazuhDetection } from './adapters/wazuh.js';
import { passingError } from './event-incidents.js';

const MAX_ID = 256;
/** For how long a database that does not answer keeps the event pending, like the logs. */
const GIVE_UP_AFTER_MS = 3 * 24 * 60 * 60_000;
const RESENT_WITHIN_MS = 24 * 60 * 60_000;
/** Fields of the log an analyst and an exception look at. */
const MATCHED = ['User', 'SourceIp', 'DestinationIp', 'hostname', 'TargetFilename'] as const;

export interface DetectionEventSource {
  /** Of the receiver. */
  id: string;
  eventId: string;
  /** Of what was sent, when it says: the same sent again is stored once. */
  identity?: string;
  projectId: string;
  organizationId: string;
  receivedAt: Date;
}

async function ruleOf(event: DetectionEventSource, detection: WazuhDetection): Promise<string> {
  const values = {
    title: detection.title,
    severity: detection.severity,
    mitre_tactics: detection.mitreTactics,
    mitre_techniques: detection.mitreTechniques,
    last_seen_at: new Date(),
  };
  const row = await db
    .insertInto('external_rules')
    .values({
      organization_id: event.organizationId,
      project_id: event.projectId,
      receiver_id: event.id,
      external_id: detection.externalRuleId.slice(0, MAX_ID),
      ...values,
    })
    .onConflict((oc) =>
      oc.columns(['receiver_id', 'external_id']).where('receiver_id', 'is not', null).doUpdateSet(values)
    )
    .returning('id')
    .executeTakeFirstOrThrow();
  return row.id;
}

/**
 * Stores and groups the detections of one event, whose logs are given as they
 * are stored (masked) and with their ids. Run twice it stores them once.
 * Returns undefined when done, 'again' when the event has to stay pending, and
 * otherwise why it failed.
 */
export async function deliverDetections(
  event: DetectionEventSource,
  detections: WazuhDetection[],
  logs: LogEntry[]
): Promise<'again' | { error: string } | undefined> {
  try {
    const known = detections.filter((d) => logs[d.logIndex]);
    const matches = [];
    for (const detection of known) {
      const fields = (logs[detection.logIndex].metadata ?? {}) as Record<string, unknown>;
      matches.push({
        source: { kind: 'external' as const, externalRuleId: await ruleOf(event, detection) },
        logIndex: detection.logIndex,
        ruleTitle: detection.title,
        ruleLevel: detection.severity,
        mitreTactics: detection.mitreTactics ?? undefined,
        mitreTechniques: detection.mitreTechniques ?? undefined,
        matchedFields: {
          ...Object.fromEntries(MATCHED.filter((name) => fields[name] !== undefined).map((n) => [n, fields[n]])),
          // Read back by grouping (countedForKey).
          ...(detection.fileIntegrity && { wazuh_group: 'syscheck' }),
        },
      });
    }
    if (matches.length === 0) return undefined;

    const read = await loadLogReader(event.organizationId, event.projectId);
    const { ids, silent } = await recordDetections({
      organizationId: event.organizationId,
      projectId: event.projectId,
      logs,
      matches,
      entities: (match) => read(logs[match.logIndex], match.quiet ?? false),
      job: {
        id: `receiver-event:${event.identity ?? event.eventId}`,
        // The first copy of an alert can have been stored long before this one.
        queuedAt: new Date(event.receivedAt.getTime() - (event.identity ? RESENT_WITHIN_MS : 0)),
      },
    });
    const stored = ids.filter((id, i): id is string => id !== null && !silent[i]);
    // Whatever fails from here on stays pending for the recovery job.
    try {
      await afterGrouping(event.organizationId, await groupDetections(stored, event.organizationId));
    } catch (error) {
      console.error('[ReceiverEvent] detections left for the recovery job:', error instanceof Error ? error.name : error);
    }
    return undefined;
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error('[ReceiverEvent] detections not stored:', reason);
    if (passingError(err) && Date.now() - event.receivedAt.getTime() < GIVE_UP_AFTER_MS) return 'again';
    return { error: `detections not stored: ${reason}` };
  }
}
