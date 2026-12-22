/**
 * The mappings and field aliases an organization confirmed. Every query
 * carries the organization id.
 */

import { sql } from 'kysely';
import { db } from '../../../database/connection.js';
import { createResolver, type AliasRow, type LogsourceResolver, type MappingRow } from './resolver.js';
import { listBuiltInAliases, type LogsourceTarget } from './aliases.js';
import { requestReadiness } from './readiness-queue.js';

export const DEFAULT_QUIET_HOURS = 24;
const HOUR_MS = 60 * 60 * 1000;
/** More than anyone needs; a bound on what every detection job reads. */
export const MAX_MAPPINGS = 1000;

export class MappingError extends Error {
  constructor(message: string, readonly statusCode: 400 | 404 | 409 = 400) {
    super(message);
    this.name = 'MappingError';
  }
}

export interface LogsourceMapping {
  id: string;
  projectId: string | null;
  servicePattern: string;
  product: string | null;
  category: string | null;
  service: string | null;
  quietUntil: string | null;
  createdBy: string | null;
  createdAt: string;
}

export interface FieldAlias {
  id: string;
  projectId: string | null;
  servicePattern: string | null;
  field: string;
  aliases: string[];
  quietUntil: string | null;
  createdAt: string;
  updatedAt: string;
}

const iso = (value: Date | string | null): string | null => (value ? new Date(value).toISOString() : null);
const quietDate = (hours: number, now: Date): Date | null => (hours > 0 ? new Date(now.getTime() + hours * HOUR_MS) : null);

/** Rows of the organization that apply to a project: its own and the organization-wide ones. */
function scope<T>(query: T, projectId: string | undefined): T {
  return (query as any).where((eb: any) =>
    projectId ? eb.or([eb('project_id', 'is', null), eb('project_id', '=', projectId)]) : eb('project_id', 'is', null)
  ) as T;
}

export async function loadMappingRows(organizationId: string, projectId?: string): Promise<MappingRow[]> {
  const rows = await scope(
    db
      .selectFrom('sigma_logsource_mappings')
      .select(['service_pattern', 'product', 'category', 'service', 'quiet_until'])
      .where('organization_id', '=', organizationId),
    projectId
  ).execute();
  return rows.map((r) => ({
    servicePattern: r.service_pattern,
    product: r.product,
    category: r.category,
    service: r.service,
    quietUntil: r.quiet_until ? new Date(r.quiet_until) : null,
  }));
}

export async function loadAliasRows(organizationId: string, projectId?: string): Promise<AliasRow[]> {
  const rows = await scope(
    db
      .selectFrom('sigma_field_aliases')
      .select(['project_id', 'service_pattern', 'field', 'aliases', 'quiet_aliases', 'quiet_until', 'removed_at'])
      .where('organization_id', '=', organizationId),
    projectId
  ).execute();
  return rows.map((r) => ({
    field: r.field,
    aliases: r.aliases,
    quietAliases: r.quiet_aliases,
    quietUntil: r.quiet_until ? new Date(r.quiet_until) : null,
    servicePattern: r.service_pattern,
    projectScoped: r.project_id !== null,
    ...(r.removed_at ? { removed: true } : {}),
  }));
}

/** Null when the organization has mapped nothing: the engine then does as it always did. */
export async function loadLogsourceResolver(
  organizationId: string,
  projectId?: string
): Promise<LogsourceResolver | null> {
  const mappings = await loadMappingRows(organizationId, projectId);
  if (mappings.length === 0) return null;
  return createResolver(mappings, await loadAliasRows(organizationId, projectId));
}

export async function assertOwnProject(organizationId: string, projectId: string): Promise<void> {
  const project = await db
    .selectFrom('projects')
    .select('id')
    .where('id', '=', projectId)
    .where('organization_id', '=', organizationId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst();
  if (!project) throw new MappingError('Project not found', 404);
}

function toMapping(row: any): LogsourceMapping {
  return {
    id: row.id,
    projectId: row.project_id,
    servicePattern: row.service_pattern,
    product: row.product,
    category: row.category,
    service: row.service,
    quietUntil: iso(row.quiet_until),
    createdBy: row.created_by,
    createdAt: iso(row.created_at)!,
  };
}

export async function listMappings(organizationId: string, projectId?: string): Promise<LogsourceMapping[]> {
  let query = db.selectFrom('sigma_logsource_mappings').selectAll().where('organization_id', '=', organizationId);
  if (projectId) query = scope(query, projectId);
  const rows = await query.orderBy('service_pattern').orderBy('created_at').orderBy('id').execute();
  return rows.map(toMapping);
}

export interface CreateMappingInput {
  organizationId: string;
  projectId?: string | null;
  servicePattern: string;
  targets: LogsourceTarget[];
  quietHours?: number;
  userId: string | null;
}

/** Add the targets a pattern does not have yet. Existing ones are left as they are. */
export async function createMappings(input: CreateMappingInput, now: Date = new Date()): Promise<LogsourceMapping[]> {
  if (input.projectId) await assertOwnProject(input.organizationId, input.projectId);
  const count = await db
    .selectFrom('sigma_logsource_mappings')
    .select((eb) => eb.fn.countAll().as('count'))
    .where('organization_id', '=', input.organizationId)
    .executeTakeFirst();
  if (Number(count?.count ?? 0) + input.targets.length > MAX_MAPPINGS) {
    throw new MappingError(`An organization can have at most ${MAX_MAPPINGS} mappings`, 409);
  }
  const quietUntil = quietDate(input.quietHours ?? DEFAULT_QUIET_HOURS, now);
  const rows = await db
    .insertInto('sigma_logsource_mappings')
    .values(
      input.targets.map((t) => ({
        organization_id: input.organizationId,
        project_id: input.projectId ?? null,
        service_pattern: input.servicePattern,
        product: t.product ?? null,
        category: t.category ?? null,
        service: t.service ?? null,
        quiet_until: quietUntil,
        created_by: input.userId,
      }))
    )
    .onConflict((oc) => oc.doNothing())
    .returningAll()
    .execute();
  if (rows.length > 0) await requestReadiness(input.organizationId, input.projectId ?? undefined);
  return rows.map(toMapping);
}

/** Shorten the quiet period of a mapping, or end it with 0. It is never made longer. */
export async function shortenMappingQuiet(
  id: string,
  organizationId: string,
  quietHours: number,
  now: Date = new Date()
): Promise<LogsourceMapping> {
  const until = quietDate(quietHours, now);
  const row = await db
    .updateTable('sigma_logsource_mappings')
    .set({
      // LEAST ignores NULL: a mapping that is not quiet stays so.
      quiet_until: until
        ? sql<Date>`CASE WHEN quiet_until IS NULL THEN NULL ELSE LEAST(quiet_until, ${until}::timestamptz) END`
        : null,
      updated_at: now,
    })
    .where('id', '=', id)
    .where('organization_id', '=', organizationId)
    .returningAll()
    .executeTakeFirst();
  if (!row) throw new MappingError('Mapping not found', 404);
  return toMapping(row);
}

export async function deleteMapping(id: string, organizationId: string): Promise<LogsourceMapping> {
  const row = await db
    .deleteFrom('sigma_logsource_mappings')
    .where('id', '=', id)
    .where('organization_id', '=', organizationId)
    .returningAll()
    .executeTakeFirst();
  if (!row) throw new MappingError('Mapping not found', 404);
  await requestReadiness(organizationId, row.project_id ?? undefined);
  return toMapping(row);
}

function toAlias(row: any): FieldAlias {
  return {
    id: row.id,
    projectId: row.project_id,
    servicePattern: row.service_pattern,
    field: row.field,
    aliases: row.aliases,
    quietUntil: iso(row.quiet_until),
    createdAt: iso(row.created_at)!,
    updatedAt: iso(row.updated_at)!,
  };
}

export async function listAliases(organizationId: string): Promise<FieldAlias[]> {
  const rows = await db
    .selectFrom('sigma_field_aliases')
    .selectAll()
    .where('organization_id', '=', organizationId)
    .where('removed_at', 'is', null)
    .orderBy('field')
    .orderBy('id')
    .execute();
  return rows.map(toAlias);
}

export interface SetAliasInput {
  organizationId: string;
  projectId?: string | null;
  servicePattern?: string | null;
  field: string;
  aliases: string[];
  quietHours?: number;
  userId: string | null;
}

/**
 * Set the whole list of names a field is read from. The names that were not in
 * use before are quiet for a while, like a new mapping; the others are not
 * touched, so nothing that was found before goes quiet.
 */
export async function setAlias(input: SetAliasInput, now: Date = new Date()): Promise<FieldAlias> {
  if (input.projectId) await assertOwnProject(input.organizationId, input.projectId);
  const projectId = input.projectId ?? null;
  const pattern = input.servicePattern ?? null;
  const aliases = [...new Set(input.aliases)];

  const rows = await db
    .selectFrom('sigma_field_aliases')
    .selectAll()
    .where('organization_id', '=', input.organizationId)
    .where('field', '=', input.field)
    .execute();
  const existing = rows.find((r) => r.project_id === projectId && r.service_pattern === pattern);
  const running = !!existing?.quiet_until && new Date(existing.quiet_until).getTime() > now.getTime();
  const stillQuiet = running && !existing!.removed_at ? existing!.quiet_aliases : [];
  // Without a row of its own, or with one deleted long enough ago, the
  // built-in names were in use.
  const before = existing && (running || !existing.removed_at)
    ? existing.aliases
    : listBuiltInAliases().filter((a) => a.field === input.field).flatMap((a) => a.aliases);
  const added = aliases.filter((a) => !before.includes(a));
  const quietAliases = [...new Set([...added, ...stillQuiet.filter((a) => aliases.includes(a))])];
  const hours = input.quietHours ?? DEFAULT_QUIET_HOURS;
  const quiet = quietAliases.length > 0 && hours > 0;
  const quietUntil = !quiet
    ? null
    : added.length > 0
      ? quietDate(hours, now)
      : new Date(existing!.quiet_until!);
  const values = {
    aliases,
    quiet_aliases: quiet ? quietAliases : [],
    quiet_until: quietUntil,
    removed_at: null,
    updated_at: now,
  };

  const row = existing
    ? await db
        .updateTable('sigma_field_aliases')
        .set(values)
        .where('id', '=', existing.id)
        .where('organization_id', '=', input.organizationId)
        .returningAll()
        .executeTakeFirstOrThrow()
    : await db
        .insertInto('sigma_field_aliases')
        .values({
          ...values,
          organization_id: input.organizationId,
          project_id: projectId,
          service_pattern: pattern,
          field: input.field,
          created_by: input.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
  await requestReadiness(input.organizationId, projectId ?? undefined);
  return toAlias(row);
}

/**
 * Delete an alias row: the names of the field are again the ones of the other
 * rows, or the built-in ones. When that brings back names that were not in use,
 * those are quiet for a while, like after any other change, so the row stays,
 * out of sight, until then.
 */
export async function deleteAlias(
  id: string,
  organizationId: string,
  quietHours: number = DEFAULT_QUIET_HOURS,
  now: Date = new Date()
): Promise<FieldAlias> {
  const row = await db.transaction().execute(async (trx) => {
    const found = await trx
      .selectFrom('sigma_field_aliases')
      .selectAll()
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .where('removed_at', 'is', null)
      .forUpdate()
      .executeTakeFirst();
    if (!found) throw new MappingError('Alias not found', 404);

    const others = await trx
      .selectFrom('sigma_field_aliases')
      .select(['id', 'aliases'])
      .where('organization_id', '=', organizationId)
      .where('field', '=', found.field)
      .where('removed_at', 'is', null)
      .execute();
    const running = !!found.quiet_until && new Date(found.quiet_until).getTime() > now.getTime();
    const inUse = running ? found.aliases.filter((a) => !found.quiet_aliases.includes(a)) : found.aliases;
    const back = [
      ...listBuiltInAliases().filter((a) => a.field === found.field).flatMap((a) => a.aliases),
      ...others.filter((o) => o.id !== id).flatMap((o) => o.aliases),
    ];
    const quietUntil = back.some((name) => !inUse.includes(name)) ? quietDate(quietHours, now) : null;

    // Also the rows deleted earlier whose quiet period is over.
    await trx
      .deleteFrom('sigma_field_aliases')
      .where('organization_id', '=', organizationId)
      .where((eb) =>
        eb.or([
          ...(quietUntil ? [] : [eb('id', '=', id)]),
          eb.and([eb('removed_at', 'is not', null), eb('quiet_until', '<=', now)]),
        ])
      )
      .execute();
    if (!quietUntil) return found;
    return trx
      .updateTable('sigma_field_aliases')
      .set({ aliases: inUse, quiet_aliases: [], quiet_until: quietUntil, removed_at: now, updated_at: now })
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .returningAll()
      .executeTakeFirstOrThrow();
  });
  await requestReadiness(organizationId, row.project_id ?? undefined);
  return toAlias(row);
}
