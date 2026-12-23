/** Detectors of every kind. Every query is scoped to the organization. */
import { sql, type Selectable } from 'kysely';
import { db } from '../../../database/connection.js';
import type { DetectorsTable } from '../../../database/types.js';
import { detectorKind } from './kinds.js';
import { DetectorError, type DetectorListItem, type DetectorState, type DetectorType, type DetectorView } from './types.js';

const LIST_LIMIT = 500;
/** Each detector costs a job of its own: one organization cannot make any number of them. */
export const MAX_DETECTORS_PER_ORGANIZATION = 20;

const iso = (value: Date | string | null) => (value ? new Date(value).toISOString() : null);

function view(row: Selectable<DetectorsTable>): DetectorView {
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    projectId: row.project_id,
    state: row.state,
    severity: row.severity,
    config: row.config,
    opensIncident: row.opens_incident,
    channelIds: row.channel_ids ?? [],
    emailRecipients: row.email_recipients ?? [],
    lastFiredAt: iso(row.last_fired_at),
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  };
}

export async function listDetectors(organizationId: string): Promise<DetectorListItem[]> {
  const rows = await db
    .selectFrom('detectors')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .orderBy('created_at')
    .limit(LIST_LIMIT)
    .execute();
  const summaries = new Map<string, Record<string, unknown>>();
  for (const type of new Set(rows.map((r) => r.type))) {
    const ids = rows.filter((r) => r.type === type).map((r) => r.id);
    const found = await detectorKind(type)?.summarize?.(organizationId, ids);
    for (const [id, summary] of found ?? []) summaries.set(id, summary);
  }
  return rows.map((r) => ({ ...view(r), summary: summaries.get(r.id) ?? null }));
}

export async function getDetector(organizationId: string, id: string): Promise<DetectorView> {
  const row = await db
    .selectFrom('detectors')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .where('id', '=', id)
    .executeTakeFirst();
  if (!row) throw new DetectorError('Detector not found', 404);
  return view(row);
}

function kindOf(type: DetectorType) {
  const kind = detectorKind(type);
  if (!kind) throw new DetectorError('Unknown type of detector');
  return kind;
}

async function checkReferences(organizationId: string, projectId?: string | null, channelIds?: string[]): Promise<void> {
  if (projectId) {
    const project = await db
      .selectFrom('projects')
      .select('id')
      .where('id', '=', projectId)
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!project) throw new DetectorError('Project not found', 404);
  }
  if (channelIds?.length) {
    const found = await db
      .selectFrom('notification_channels')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('id', 'in', channelIds)
      .execute();
    if (found.length !== new Set(channelIds).size) throw new DetectorError('Destination not found', 404);
  }
}

export interface DetectorInput {
  name: string;
  projectId?: string | null;
  severity?: DetectorView['severity'];
  opensIncident?: boolean;
  channelIds?: string[];
  emailRecipients?: string[];
  config: unknown;
}

function checkActions(type: DetectorType, input: Partial<DetectorInput>): void {
  const kind = kindOf(type);
  if (input.opensIncident && !kind.canOpenIncidents) throw new DetectorError('This detector does not open incidents');
  if (input.emailRecipients?.length && !kind.takesEmailRecipients) {
    throw new DetectorError('This detector sends to destinations, not to email addresses');
  }
}

export async function createDetector(
  organizationId: string,
  type: DetectorType,
  input: DetectorInput & { state?: 'draft' | 'test' },
  userId: string,
): Promise<DetectorView> {
  const kind = kindOf(type);
  checkActions(type, input);
  const projectId = input.projectId ?? null;
  await checkReferences(organizationId, projectId, input.channelIds);
  const config = await kind.parseConfig(input.config, { organizationId, projectId });
  const row = await db.transaction().execute(async (trx) => {
    // Two creations at once must not both be the last one allowed.
    await sql`SELECT pg_advisory_xact_lock(hashtext(${`logtide:detectors:${organizationId}`}))`.execute(trx);
    const { count } = await trx
      .selectFrom('detectors')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('organization_id', '=', organizationId)
      .executeTakeFirstOrThrow();
    if (Number(count) >= MAX_DETECTORS_PER_ORGANIZATION) {
      throw new DetectorError(`An organization can have at most ${MAX_DETECTORS_PER_ORGANIZATION} detectors`, 409);
    }
    return trx
    .insertInto('detectors')
    .values({
      organization_id: organizationId,
      project_id: projectId,
      type,
      name: input.name,
      // Never straight to production: a detector is tried before it wakes anybody.
      state: input.state ?? 'test',
      severity: input.severity ?? kind.defaults.severity,
      config: JSON.stringify(config),
      opens_incident: input.opensIncident ?? kind.defaults.opensIncident,
      channel_ids: input.channelIds ?? null,
      email_recipients: input.emailRecipients ?? null,
      last_fired_at: null,
      created_by: userId,
    })
    .returningAll()
    .executeTakeFirstOrThrow();
  });
  const detector = view(row);
  kind.onChange?.();
  if (detector.state === 'test') await kind.onActivate?.(detector, organizationId);
  return detector;
}

const looks = (state: DetectorState) => state === 'test' || state === 'production';

export async function updateDetector(
  organizationId: string,
  id: string,
  patch: Partial<DetectorInput> & { state?: DetectorState },
): Promise<DetectorView> {
  const current = await getDetector(organizationId, id);
  const kind = kindOf(current.type);
  if (patch.state === 'production' && !looks(current.state)) {
    throw new DetectorError('Put the detector in test before production', 409);
  }
  checkActions(current.type, patch);
  const projectId = patch.projectId === undefined ? current.projectId : patch.projectId;
  await checkReferences(organizationId, patch.projectId, patch.channelIds);
  const config =
    patch.config === undefined ? undefined : await kind.parseConfig(patch.config, { organizationId, projectId });
  const row = await db
    .updateTable('detectors')
    .set({
      ...(patch.name !== undefined && { name: patch.name }),
      ...(patch.projectId !== undefined && { project_id: patch.projectId }),
      ...(patch.severity !== undefined && { severity: patch.severity }),
      ...(patch.opensIncident !== undefined && { opens_incident: patch.opensIncident }),
      ...(patch.channelIds !== undefined && { channel_ids: patch.channelIds }),
      ...(patch.emailRecipients !== undefined && { email_recipients: patch.emailRecipients }),
      ...(config !== undefined && { config: JSON.stringify(config) }),
      ...(patch.state !== undefined && { state: patch.state }),
      updated_at: new Date(),
    })
    .where('organization_id', '=', organizationId)
    .where('id', '=', id)
    .returningAll()
    .executeTakeFirstOrThrow();
  const detector = view(row);
  kind.onChange?.();
  if (looks(detector.state) && !looks(current.state)) await kind.onActivate?.(detector, organizationId);
  if (current.state === 'test' && detector.state === 'production') await kind.onPromote?.(detector, organizationId);
  return detector;
}

/** What belongs to the detector goes with it; its detections stay. */
export async function deleteDetector(organizationId: string, id: string): Promise<void> {
  const detector = await getDetector(organizationId, id);
  const kind = kindOf(detector.type);
  await kind.onDelete?.(detector, organizationId);
  await db.deleteFrom('detectors').where('organization_id', '=', organizationId).where('id', '=', id).execute();
  kind.onChange?.();
}

export async function previewDetector(
  organizationId: string,
  type: DetectorType,
  input: { projectId?: string | null; config: unknown },
): Promise<unknown> {
  const kind = kindOf(type);
  const context = { organizationId, projectId: input.projectId ?? null };
  await checkReferences(organizationId, context.projectId);
  return kind.preview(context, await kind.parseConfig(input.config, context));
}
