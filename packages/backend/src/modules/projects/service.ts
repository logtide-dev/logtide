import { sql } from 'kysely';
import { db } from '../../database/connection.js';
import type { Project, StatusPageVisibility } from '@logtide/shared';
import bcrypt from 'bcrypt';
import { validateSlug } from '../../utils/slug.js';
import { CacheManager } from '../../utils/cache.js';
import { capabilities } from '../../capabilities/index.js';
import { resolveAllForProject } from '../project-health/repository.js';

function generateProjectSlug(name: string): string {
  // Built char by char: no regex runs over the caller-supplied name.
  let base = '';
  let pendingDash = false;
  for (const ch of name.toLowerCase()) {
    if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) {
      if (pendingDash && base) base += '-';
      pendingDash = false;
      base += ch;
    } else {
      pendingDash = true;
    }
  }
  return base || 'project';
}

export type DataAvailabilityKind = 'logs' | 'traces' | 'metrics';

/**
 * What a project has received so far, read from Postgres flags only (never the
 * reservoir). logs/traces/metrics come from projects.has_*_at, which are
 * LAST-write times refreshed at most every 5 minutes per process, so
 * lastEventAt (max of the flags) is accurate to about 5 minutes and firstAt
 * (min of the non-null flags) means "earliest signal timestamp the server
 * knows", not the true first event.
 */
export interface FirstSignal {
  logs: boolean;
  traces: boolean;
  metrics: boolean;
  errors: boolean;
  firstAt: string | null;
  lastEventAt: string | null;
}

function toTime(ts: Date | string | null): number | null {
  if (ts === null || ts === undefined) return null;
  const t = (ts instanceof Date ? ts : new Date(ts)).getTime();
  return Number.isNaN(t) ? null : t;
}

const DATA_AVAILABILITY_COLUMNS: Record<DataAvailabilityKind, 'has_logs_at' | 'has_traces_at' | 'has_metrics_at'> = {
  logs: 'has_logs_at',
  traces: 'has_traces_at',
  metrics: 'has_metrics_at',
};

// Debounce window: after a successful UPDATE we skip further UPDATEs for the
// same (projectId, kind) for this many ms. Prevents UPDATE spam on hot ingest
// paths; the timestamp precision we need is "roughly this hour", not ms-accurate.
const MARK_HAS_DATA_DEBOUNCE_MS = 5 * 60 * 1000;
const markHasDataLastUpdate = new Map<string, number>();

/** The status page access settings are not a valid combination (route answers 400). */
export class StatusPagePasswordError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StatusPagePasswordError';
  }
}

export interface CreateProjectInput {
  organizationId: string;
  userId: string;
  name: string;
  description?: string;
}

export interface UpdateProjectInput {
  name?: string;
  description?: string | null;
  slug?: string;
  statusPageVisibility?: StatusPageVisibility;
  statusPagePassword?: string;
}

export interface ProjectSkewHealth {
  /** Total skewed records seen in the last 24h. */
  count24h: number;
  /** Worst past delta across the window, in ms. */
  maxPastMs: number;
  /** Worst future delta across the window, in ms. */
  maxFutureMs: number;
  lastSeenAt: string;
}

/** Per-signal skew health (span-metric-skew). Each entry is null when that
 * signal had no skew in the 24h window. */
export interface ProjectSkewHealthMap {
  logs: ProjectSkewHealth | null;
  spans: ProjectSkewHealth | null;
  metrics: ProjectSkewHealth | null;
}

const SKEW_TYPE_TO_SIGNAL: Record<string, keyof ProjectSkewHealthMap> = {
  'ingestion.timestamp_skew': 'logs',
  'ingestion.span_timestamp_skew': 'spans',
  'ingestion.metric_timestamp_skew': 'metrics',
};

// All columns returned on every Project fetch
const PROJECT_COLUMNS = [
  'id',
  'organization_id',
  'name',
  'description',
  'slug',
  'status_page_visibility',
  'status_page_password_hash',
  'trace_sample_rate',
  'deleted_at',
  'created_at',
  'updated_at',
] as const;

/** Shortest status page password accepted when one is set. */
export const STATUS_PAGE_PASSWORD_MIN_LENGTH = 8;

export const STATUS_PAGE_PASSWORD_REQUIRED_MESSAGE =
  'A password is required for a password-protected status page';

/**
 * Password protected without a stored password would lock everybody out of the
 * page. Returns the problem to report, or null when the combination is fine.
 */
export function statusPagePasswordProblem(args: {
  effectiveVisibility: StatusPageVisibility;
  newPassword: string | undefined;
  passwordAlreadySet: boolean;
}): string | null {
  if (args.effectiveVisibility !== 'password') return null;
  if (args.newPassword !== undefined) {
    return args.newPassword.length >= STATUS_PAGE_PASSWORD_MIN_LENGTH
      ? null
      : `The status page password must be at least ${STATUS_PAGE_PASSWORD_MIN_LENGTH} characters`;
  }
  return args.passwordAlreadySet ? null : STATUS_PAGE_PASSWORD_REQUIRED_MESSAGE;
}

function mapProject(p: {
  id: string;
  organization_id: string;
  name: string;
  description: string | null;
  slug: string;
  status_page_visibility: StatusPageVisibility;
  status_page_password_hash?: string | null;
  trace_sample_rate: string;
  deleted_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}): Project {
  return {
    id: p.id,
    organizationId: p.organization_id,
    name: p.name,
    description: p.description || undefined,
    slug: p.slug,
    statusPageVisibility: p.status_page_visibility,
    statusPagePasswordSet: !!p.status_page_password_hash,
    traceSampleRate: Number(p.trace_sample_rate),
    deletedAt: p.deleted_at ? new Date(p.deleted_at) : null,
    createdAt: new Date(p.created_at),
    updatedAt: new Date(p.updated_at),
  };
}

export class ProjectsService {
  /**
   * Check if user has access to organization
   */
  async checkOrganizationAccess(organizationId: string, userId: string): Promise<void> {
    const member = await db
      .selectFrom('organization_members')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('user_id', '=', userId)
      .executeTakeFirst();

    if (!member) {
      throw new Error('You do not have access to this organization');
    }
  }

  /** Count active (not soft-deleted) projects of an organization (capability limit input). */
  async countActiveForOrg(organizationId: string): Promise<number> {
    const row = await db
      .selectFrom('projects')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    return Number(row?.count ?? 0);
  }

  /** Count active projects whose status page is on (capability limit input). */
  async countStatusPagesForOrg(organizationId: string): Promise<number> {
    const row = await db
      .selectFrom('projects')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .where('status_page_visibility', '<>', 'disabled')
      .executeTakeFirst();
    return Number(row?.count ?? 0);
  }

  /**
   * Create a new project
   */
  async createProject(input: CreateProjectInput): Promise<Project> {
    // Check if user has access to organization
    await this.checkOrganizationAccess(input.organizationId, input.userId);

    // Check if active project with same name already exists in this organization
    const existing = await db
      .selectFrom('projects')
      .select('id')
      .where('organization_id', '=', input.organizationId)
      .where('name', '=', input.name)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();

    if (existing) {
      throw new Error('A project with this name already exists in this organization');
    }

    // Generate a unique slug among active projects within the organization
    const baseSlug = generateProjectSlug(input.name);
    let slug = baseSlug;
    let suffix = 2;
    while (true) {
      const conflict = await db
        .selectFrom('projects')
        .select('id')
        .where('organization_id', '=', input.organizationId)
        .where('slug', '=', slug)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      if (!conflict) break;
      slug = `${baseSlug}-${suffix++}`;
    }

    const project = await db
      .insertInto('projects')
      .values({
        organization_id: input.organizationId,
        user_id: input.userId,
        name: input.name,
        description: input.description || null,
        slug,
      })
      .returning(PROJECT_COLUMNS)
      .executeTakeFirstOrThrow();

    return mapProject(project);
  }

  /**
   * Get all active (non-deleted) projects for an organization
   */
  async getOrganizationProjects(organizationId: string, userId: string): Promise<Project[]> {
    await this.checkOrganizationAccess(organizationId, userId);

    const projects = await db
      .selectFrom('projects')
      .select(PROJECT_COLUMNS)
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .orderBy('created_at', 'desc')
      .execute();

    return projects.map(mapProject);
  }

  /**
   * Get all projects for an organization, including soft-deleted ones.
   * Used by the GET /projects?includeDeleted=true endpoint.
   */
  async getOrganizationProjectsIncludingDeleted(organizationId: string, userId: string): Promise<Project[]> {
    await this.checkOrganizationAccess(organizationId, userId);

    const projects = await db
      .selectFrom('projects')
      .select(PROJECT_COLUMNS)
      .where('organization_id', '=', organizationId)
      .orderBy('deleted_at', 'desc') // active (null) first — DESC puts NULLs first in Postgres
      .orderBy('created_at', 'desc')
      .execute();

    return projects.map(mapProject);
  }

  /**
   * Check that a project exists and belongs to the given organization.
   *
   * Used to prevent cross-tenant access when a request supplies both an
   * organizationId (membership-checked) and an untrusted projectId. Project
   * UUIDs appear in dashboard URLs and client API calls, so they must never be
   * treated as authorization tokens on their own.
   *
   * Intentionally includes soft-deleted projects so ACL semantics remain
   * consistent during the grace window.
   */
  async projectBelongsToOrg(projectId: string, organizationId: string): Promise<boolean> {
    const row = await db
      .selectFrom('projects')
      .select('id')
      .where('id', '=', projectId)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();

    return !!row;
  }

  /**
   * Get a project by ID.
   *
   * Returns soft-deleted projects too — callers that only want active projects
   * should check project.deletedAt themselves.
   */
  async getProjectById(projectId: string, userId: string): Promise<Project | null> {
    const project = await db
      .selectFrom('projects')
      .innerJoin('organization_members', 'projects.organization_id', 'organization_members.organization_id')
      .select([
        'projects.id',
        'projects.organization_id',
        'projects.name',
        'projects.description',
        'projects.slug',
        'projects.status_page_visibility',
        'projects.status_page_password_hash',
        'projects.trace_sample_rate',
        'projects.deleted_at',
        'projects.created_at',
        'projects.updated_at',
      ])
      .where('projects.id', '=', projectId)
      .where('organization_members.user_id', '=', userId)
      .executeTakeFirst();

    if (!project) {
      return null;
    }

    return mapProject(project);
  }

  /**
   * Per-project ingestion health (#279, span-metric-skew). Reads the clock skew
   * counters written by ingestLogs/ingestSpans/ingestMetrics, aggregated in SQL
   * with one round trip per project (GROUP BY type keeps it a single query
   * instead of three). Filters on (organization_id, type, time) plus project_id,
   * so the planner favors idx_metering_org_type_time: type is highly selective
   * while (org, project, 24h) alone matches every metering row for the project.
   * metadata->>'x' yields text, so each field is cast to float8 before MAX to
   * avoid a lexicographic (string) max. With GROUP BY, a signal with zero
   * matching rows simply produces no row (rather than one row of NULLs), so
   * each entry of the returned map starts null and is only filled in for types
   * that actually matched.
   */
  async getIngestionHealth(
    organizationId: string,
    projectId: string,
  ): Promise<{ skew: ProjectSkewHealthMap }> {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000);

    const query = sql<{
      type: string;
      count24h: number | string | null;
      max_past_ms: number | string | null;
      max_future_ms: number | string | null;
      last_seen_at: Date | string | null;
    }>`
      SELECT
        type,
        COALESCE(SUM(quantity), 0)::float8 AS count24h,
        COALESCE(MAX((metadata->>'maxPastMs')::float8), 0) AS max_past_ms,
        COALESCE(MAX((metadata->>'maxFutureMs')::float8), 0) AS max_future_ms,
        MAX(time) AS last_seen_at
      FROM metering_events
      WHERE organization_id = ${organizationId}
        AND project_id = ${projectId}
        AND type IN ('ingestion.timestamp_skew', 'ingestion.span_timestamp_skew', 'ingestion.metric_timestamp_skew')
        AND time >= ${since}
      GROUP BY type
    `;
    const result = await query.execute(db);

    const toNumber = (value: number | string | null): number =>
      typeof value === 'number' ? value : parseFloat(value ?? '0');

    const skew: ProjectSkewHealthMap = { logs: null, spans: null, metrics: null };

    for (const row of result.rows) {
      const signal = SKEW_TYPE_TO_SIGNAL[row.type];
      if (!signal) continue;

      const lastSeenAt = row.last_seen_at instanceof Date ? row.last_seen_at : new Date(row.last_seen_at as string);

      skew[signal] = {
        count24h: toNumber(row.count24h),
        maxPastMs: toNumber(row.max_past_ms),
        maxFutureMs: toNumber(row.max_future_ms),
        lastSeenAt: lastSeenAt.toISOString(),
      };
    }

    return { skew };
  }

  /**
   * Update a project (only active projects can be updated)
   */
  async updateProject(
    projectId: string,
    userId: string,
    input: UpdateProjectInput
  ): Promise<Project | null> {
    // Check if project exists and user has access
    const existing = await this.getProjectById(projectId, userId);
    if (!existing) {
      return null;
    }

    // Prevent updating a soft-deleted project
    if (existing.deletedAt) {
      throw new Error('Cannot update a deleted project');
    }

    // If name is being changed, check for conflicts in organization (active only)
    if (input.name && input.name !== existing.name) {
      const conflict = await db
        .selectFrom('projects')
        .select('id')
        .where('organization_id', '=', existing.organizationId)
        .where('name', '=', input.name)
        .where('id', '!=', projectId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();

      if (conflict) {
        throw new Error('A project with this name already exists in this organization');
      }
    }

    if (input.slug !== undefined && input.slug !== existing.slug) {
      const validationError = validateSlug(input.slug);
      if (validationError) {
        throw new Error(validationError);
      }
      const slugConflict = await db
        .selectFrom('projects')
        .select('id')
        .where('organization_id', '=', existing.organizationId)
        .where('slug', '=', input.slug)
        .where('id', '!=', projectId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst();
      if (slugConflict) {
        throw new Error('A project with this slug already exists in this organization');
      }
    }

    const passwordProblem = statusPagePasswordProblem({
      effectiveVisibility: input.statusPageVisibility ?? existing.statusPageVisibility,
      newPassword: input.statusPagePassword,
      // Leaving password mode clears the hash, so only a project already in password mode has one.
      passwordAlreadySet:
        existing.statusPageVisibility === 'password' && existing.statusPagePasswordSet === true,
    });
    if (passwordProblem) {
      throw new StatusPagePasswordError(passwordProblem);
    }

    // Build update set
    const updateSet: Record<string, unknown> = { updated_at: new Date() };
    if (input.name) updateSet.name = input.name;
    if (input.slug !== undefined) updateSet.slug = input.slug;
    if (input.description !== undefined) updateSet.description = input.description || null;
    if (input.statusPageVisibility !== undefined) {
      updateSet.status_page_visibility = input.statusPageVisibility;
      // Clear password hash when switching away from password mode
      if (input.statusPageVisibility !== 'password') {
        updateSet.status_page_password_hash = null;
      }
    }
    // Only hash password when setting visibility to 'password' (or already in password mode)
    const effectiveVisibility = input.statusPageVisibility ?? existing.statusPageVisibility;
    if (input.statusPagePassword !== undefined && effectiveVisibility === 'password') {
      updateSet.status_page_password_hash = await bcrypt.hash(input.statusPagePassword, 10);
    }

    const project = await db
      .updateTable('projects')
      .set(updateSet)
      .where('id', '=', projectId)
      .where('organization_id', '=', existing.organizationId)
      .returning(PROJECT_COLUMNS)
      .executeTakeFirst();

    if (!project) {
      return null;
    }

    return mapProject(project);
  }

  /**
   * Verify a password against a project's status page password hash
   */
  async verifyStatusPagePassword(projectId: string, password: string): Promise<boolean> {
    const row = await db
      .selectFrom('projects')
      .select('status_page_password_hash')
      .where('id', '=', projectId)
      .executeTakeFirst();

    if (!row?.status_page_password_hash) return false;
    return bcrypt.compare(password, row.status_page_password_hash);
  }

  /**
   * Mark that a project has received data of a given kind. Debounced in-memory
   * to avoid hammering Postgres with UPDATE on every ingest batch. Fire-and-forget
   * from the caller: failures are logged but never bubble up into ingest.
   *
   * `onlyIfSet` refreshes the time of a project that already has such data: the
   * project is active although nothing of the request was stored.
   */
  async markHasData(
    projectId: string,
    kind: DataAvailabilityKind,
    options: { onlyIfSet?: boolean } = {}
  ): Promise<void> {
    // Its own key: an update that may change nothing must not delay the first mark.
    const cacheKey = `${projectId}:${kind}${options.onlyIfSet ? ':refresh' : ''}`;
    const lastUpdate = markHasDataLastUpdate.get(cacheKey) ?? 0;
    const now = Date.now();
    if (now - lastUpdate < MARK_HAS_DATA_DEBOUNCE_MS) return;

    // Set the cache entry optimistically so concurrent callers don't pile up
    // on the same UPDATE.
    markHasDataLastUpdate.set(cacheKey, now);

    const column = DATA_AVAILABILITY_COLUMNS[kind];
    try {
      let update = db
        .updateTable('projects')
        .set({ [column]: new Date() } as Record<string, Date>)
        .where('id', '=', projectId);
      if (options.onlyIfSet) update = update.where(column, 'is not', null);
      await update.execute();
    } catch (err) {
      // Roll back the debounce so a later call can retry.
      markHasDataLastUpdate.delete(cacheKey);
      console.error(`[projects] markHasData(${projectId}, ${kind}) failed:`, err);
    }
  }

  /**
   * Get which active projects have data per category (logs, traces, metrics).
   *
   * Reads from the cached flags on `projects` (populated by ingest-side
   * markHasData + one-shot backfill at boot). A flag is considered empty if
   * its timestamp is older than the organization retention window, which
   * handles the "data aged out" case without a background worker.
   *
   * Soft-deleted projects are excluded so they don't pollute org-wide widget counts.
   */
  async getProjectDataAvailability(
    organizationId: string,
    userId: string,
  ): Promise<{ logs: string[]; traces: string[]; metrics: string[] }> {
    await this.checkOrganizationAccess(organizationId, userId);

    const org = await db
      .selectFrom('organizations')
      .select('retention_days')
      .where('id', '=', organizationId)
      .executeTakeFirst();

    const retentionDays = org?.retention_days ?? 90;
    const staleThreshold = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);

    const projects = await db
      .selectFrom('projects')
      .select(['id', 'has_logs_at', 'has_traces_at', 'has_metrics_at'])
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .execute();

    const isFresh = (ts: Date | string | null): boolean => {
      if (ts === null) return false;
      const t = ts instanceof Date ? ts : new Date(ts);
      return t >= staleThreshold;
    };

    return {
      logs: projects.filter((p) => isFresh(p.has_logs_at)).map((p) => p.id),
      traces: projects.filter((p) => isFresh(p.has_traces_at)).map((p) => p.id),
      metrics: projects.filter((p) => isFresh(p.has_metrics_at)).map((p) => p.id),
    };
  }

  /**
   * First-signal summary for one project. Returns null when the project does
   * not exist, is soft-deleted, or the user is not a member of its organization.
   */
  async getFirstSignal(projectId: string, userId: string): Promise<FirstSignal | null> {
    const project = await this.getProjectById(projectId, userId);
    if (!project || project.deletedAt) return null;

    const flags = await db
      .selectFrom('projects')
      .select(['has_logs_at', 'has_traces_at', 'has_metrics_at'])
      .where('id', '=', projectId)
      .where('organization_id', '=', project.organizationId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();
    if (!flags) return null;

    // A switched-off error area reports no errors (the data is still collected).
    const exception = (await capabilities.has(project.organizationId, 'errors.enabled'))
      ? await db
          .selectFrom('exceptions')
          .select('id')
          .where('organization_id', '=', project.organizationId)
          .where('project_id', '=', projectId)
          .limit(1)
          .executeTakeFirst()
      : undefined;

    const times = [flags.has_logs_at, flags.has_traces_at, flags.has_metrics_at]
      .map(toTime)
      .filter((t): t is number => t !== null);

    return {
      logs: flags.has_logs_at !== null,
      traces: flags.has_traces_at !== null,
      metrics: flags.has_metrics_at !== null,
      errors: !!exception,
      firstAt: times.length ? new Date(Math.min(...times)).toISOString() : null,
      lastEventAt: times.length ? new Date(Math.max(...times)).toISOString() : null,
    };
  }

  /**
   * Last event time per active project of an organization (max of the data
   * flags), in one query so project cards need no per-project request.
   */
  async getLastEvents(organizationId: string, userId: string): Promise<Record<string, string | null>> {
    await this.checkOrganizationAccess(organizationId, userId);

    const projects = await db
      .selectFrom('projects')
      .select(['id', 'has_logs_at', 'has_traces_at', 'has_metrics_at'])
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .execute();

    const result: Record<string, string | null> = {};
    for (const p of projects) {
      const times = [p.has_logs_at, p.has_traces_at, p.has_metrics_at]
        .map(toTime)
        .filter((t): t is number => t !== null);
      result[p.id] = times.length ? new Date(Math.max(...times)).toISOString() : null;
    }
    return result;
  }

  /**
   * Soft-delete a project.
   *
   * Sets deleted_at = NOW(). The project row and all its historical
   * logs/spans/metrics remain intact. A background worker hard-deletes projects
   * past the grace window (default 30 days).
   */
  async deleteProject(projectId: string, userId: string): Promise<boolean> {
    const project = await this.getProjectById(projectId, userId);
    if (!project || project.deletedAt) {
      return false;
    }

    return this.softDeleteProject(projectId, project.organizationId);
  }

  /**
   * Soft-delete without an access check (callers have already authorized:
   * the owner path above, or the instance admin). Shared so both paths set
   * deleted_at and invalidate caches the same way.
   */
  async softDeleteProject(projectId: string, organizationId: string): Promise<boolean> {
    const result = await db
      .updateTable('projects')
      .set({ deleted_at: new Date() })
      .where('id', '=', projectId)
      .where('organization_id', '=', organizationId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst();

    const updated = Number(result.numUpdatedRows || 0) > 0;

    if (updated) {
      // Invalidate cached API key verifications for this project so ingestion is
      // rejected immediately rather than waiting for the cache TTL to expire.
      const keyHashes = await db
        .selectFrom('api_keys')
        .select('key_hash')
        .where('project_id', '=', projectId)
        .execute();
      await Promise.all(keyHashes.map((k) => CacheManager.invalidateApiKey(k.key_hash)));

      // Open health issues end with the project, silently (no resolve
      // notification). A restore starts from a clean state.
      await resolveAllForProject(organizationId, projectId, { silent: true });
    }

    return updated;
  }

  /**
   * Restore a previously soft-deleted project.
   */
  async restoreProject(projectId: string, userId: string): Promise<boolean> {
    const project = await this.getProjectById(projectId, userId);
    if (!project || !project.deletedAt) {
      return false;
    }

    // Name and slug are only unique among ACTIVE projects (partial unique
    // indexes), so while this project sat soft-deleted another active project
    // may have taken its name or slug. Restoring would then violate those
    // indexes; reject with a clear error instead of surfacing a raw DB failure.
    const conflict = await db
      .selectFrom('projects')
      .select('id')
      .where('organization_id', '=', project.organizationId)
      .where('deleted_at', 'is', null)
      .where((eb) => eb.or([eb('name', '=', project.name), eb('slug', '=', project.slug)]))
      .executeTakeFirst();

    if (conflict) {
      throw new Error('A project with this name or slug already exists in this organization');
    }

    const result = await db
      .updateTable('projects')
      .set({ deleted_at: null })
      .where('id', '=', projectId)
      .where('organization_id', '=', project.organizationId)
      .where('deleted_at', 'is not', null)
      .executeTakeFirst();

    return Number(result.numUpdatedRows || 0) > 0;
  }
}

export const projectsService = new ProjectsService();
