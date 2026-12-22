import type { Kysely } from 'kysely';
import { sql } from 'kysely';
import type { Database } from '../../database/types.js';
import type { Severity } from '@logtide/shared';
import { maintenanceService } from '../maintenances/service.js';
import { publicComponentStatus, computeOverallStatus } from './public-status.js';
import { notificationChannelsService } from '../notification-channels/index.js';
import { monitorNotificationQueue } from '../../queue/jobs/monitor-notification.js';
import type {
  Monitor,
  MonitorResult,
  UptimeBucket,
  CreateMonitorInput,
  UpdateMonitorInput,
  CheckResult,
  HttpConfig,
  SslCheckConfig,
  DnsCheckConfig,
  PublicStatusPage,
  PublicMonitorStatus,
  PublicStatusIncident,
  PublicMaintenance,
  MonitorCurrentStatus,
} from './types.js';
import {
  CheckNotDoneError,
  runHttpCheck,
  runTcpCheck,
  runHeartbeatCheck,
  runLogHeartbeatCheck,
  runSslCheck,
  runDnsCheck,
  parseTcpTarget,
  parseHostPort,
} from './checker.js';
import { flushExpiryNotices, queueOnCallResolve, runDomainCheck } from './domain-expiry/check.js';
import { takeTurns } from './domain-expiry/turns.js';
import { mapWithConcurrency } from '../../utils/concurrency.js';
import { createRegistryClient, type RegistryClient } from './domain-expiry/resolve.js';
import { reservoir } from '../../database/reservoir.js';
import { config, isSmtpConfigured } from '../../config/index.js';
import { StatusPageService } from './status-page.js';

const PUBLIC_HISTORY_DAYS = 90;
const PUBLIC_RECENT_INCIDENTS_CAP = 50;
import { hub } from '@logtide/core';
import { assertOrganizationActive, capabilities } from '../../capabilities/index.js';
import { isDueWithFloor } from './interval-floor.js';
import { DOMAIN_CHECK_DEFAULT_INTERVAL_SECONDS } from '@logtide/shared';
import { isInternalLoggingEnabled } from '../../utils/internal-logger.js';
import { incidentsService } from '../incidents/service.js';
import {
  getUptimeSummary,
  getResponseTimes,
  getOutages,
  type ResponseTimeRange,
} from './uptime-stats.js';

const MAX_CONCURRENT_CHECKS = 20;
/** Domain checks per run, and how many of them ask registries at the same time. */
const MAX_DOMAIN_CHECKS_PER_RUN = 50;
const DOMAIN_CHECK_CONCURRENCY = 5;

/** JSONB columns arrive parsed from pg, but tolerate a string and anything that is not an object. */
function parseJsonObject(value: unknown): Record<string, unknown> | null {
  if (value === null || value === undefined) return null;
  let v = value;
  if (typeof v === 'string') {
    try {
      v = JSON.parse(v);
    } catch {
      return null;
    }
  }
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

// Row type returned by the monitors LEFT JOIN monitor_status query
interface MonitorWithStatusRow {
  id: string;
  organization_id: string;
  project_id: string;
  name: string;
  type: string;
  target: string | null;
  interval_seconds: number;
  timeout_seconds: number;
  grace_period_seconds: number | null;
  failure_threshold: number;
  auto_resolve: boolean;
  enabled: boolean;
  http_config: unknown;
  severity: Severity;
  display_name?: string | null;
  group_name?: string | null;
  display_order?: number | null;
  show_on_status_page?: boolean | null;
  check_config?: unknown;
  created_at: Date;
  updated_at: Date;
  // Joined from monitor_status (aliased or direct)
  status?: string | null;
  consecutive_failures?: number | null;
  consecutive_successes?: number | null;
  last_checked_at?: Date | null;
  last_status_change_at?: Date | null;
  ms_response_time_ms?: number | null;
  last_error_code?: string | null;
  incident_id?: string | null;
  ms_detail?: unknown;
  ms_updated_at?: Date | null;
}

/** The heartbeat monitor does not exist, belongs to another tenant, or is paused. */
export class HeartbeatMonitorNotFoundError extends Error {
  constructor() {
    super('Heartbeat monitor not found or not enabled');
    this.name = 'HeartbeatMonitorNotFoundError';
  }
}

export class MonitorService {
  private domainRunActive = false;

  constructor(
    private db: Kysely<Database>,
    private registry: RegistryClient = createRegistryClient(),
  ) {}

  // ============================================================================
  // CRUD
  // ============================================================================

  async listMonitors(organizationId: string, projectId?: string | string[]): Promise<Monitor[]> {
    let query = this.db
      .selectFrom('monitors')
      .leftJoin('monitor_status', 'monitor_status.monitor_id', 'monitors.id')
      .selectAll('monitors')
      .select([
        'monitor_status.status',
        'monitor_status.consecutive_failures',
        'monitor_status.consecutive_successes',
        'monitor_status.last_checked_at',
        'monitor_status.last_status_change_at',
        'monitor_status.response_time_ms as ms_response_time_ms',
        'monitor_status.last_error_code',
        'monitor_status.incident_id',
        'monitor_status.detail as ms_detail',
        'monitor_status.updated_at as ms_updated_at',
      ])
      .where('monitors.organization_id', '=', organizationId);

    const projectIds = projectId === undefined ? [] : Array.isArray(projectId) ? projectId : [projectId];
    if (projectIds.length === 1) {
      query = query.where('monitors.project_id', '=', projectIds[0]);
    } else if (projectIds.length > 1) {
      query = query.where('monitors.project_id', 'in', projectIds);
    }

    const rows = await query.orderBy('monitors.created_at', 'asc').execute();
    return rows.map((row) => this.mapMonitor(row as MonitorWithStatusRow));
  }

  async getMonitor(id: string, organizationId: string): Promise<Monitor | null> {
    const row = await this.db
      .selectFrom('monitors')
      .leftJoin('monitor_status', 'monitor_status.monitor_id', 'monitors.id')
      .selectAll('monitors')
      .select([
        'monitor_status.status',
        'monitor_status.consecutive_failures',
        'monitor_status.consecutive_successes',
        'monitor_status.last_checked_at',
        'monitor_status.last_status_change_at',
        'monitor_status.response_time_ms as ms_response_time_ms',
        'monitor_status.last_error_code',
        'monitor_status.incident_id',
        'monitor_status.detail as ms_detail',
        'monitor_status.updated_at as ms_updated_at',
      ])
      .where('monitors.id', '=', id)
      .where('monitors.organization_id', '=', organizationId)
      .executeTakeFirst();

    return row ? this.mapMonitor(row as MonitorWithStatusRow) : null;
  }

  async countForOrg(organizationId: string): Promise<number> {
    const row = await this.db
      .selectFrom('monitors')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('organization_id', '=', organizationId)
      .executeTakeFirstOrThrow();
    return Number(row.count);
  }

  async createMonitor(input: CreateMonitorInput): Promise<Monitor> {
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .insertInto('monitors')
        .values({
          organization_id: input.organizationId,
          project_id: input.projectId,
          name: input.name,
          type: input.type,
          target: input.target ?? null,
          interval_seconds:
            input.intervalSeconds ?? (input.type === 'domain' ? DOMAIN_CHECK_DEFAULT_INTERVAL_SECONDS : 60),
          timeout_seconds: input.timeoutSeconds ?? 10,
          grace_period_seconds: input.gracePeriodSeconds ?? null,
          failure_threshold: input.failureThreshold ?? 2,
          auto_resolve: input.autoResolve ?? true,
          enabled: input.enabled ?? true,
          http_config: input.httpConfig ? (JSON.stringify(input.httpConfig) as unknown as null) : null,
          severity: input.severity ?? 'high',
          display_name: input.displayName ?? null,
          group_name: input.groupName ?? null,
          display_order: input.displayOrder ?? 0,
          show_on_status_page: input.showOnStatusPage ?? true,
          check_config: input.checkConfig ? (JSON.stringify(input.checkConfig) as unknown as null) : null,
        })
        .returningAll()
        .executeTakeFirstOrThrow();

      // Initialize status row in the same transaction
      await trx
        .insertInto('monitor_status')
        .values({ monitor_id: row.id, status: 'unknown', consecutive_failures: 0, consecutive_successes: 0 })
        .execute();

      return this.mapMonitor(row as unknown as MonitorWithStatusRow);
    });
  }

  async updateMonitor(
    id: string,
    organizationId: string,
    input: UpdateMonitorInput
  ): Promise<Monitor | null> {
    // Pausing a monitor stops its checks, it does not fix the service. The shared
    // incident is resolved silently (otherwise it would stay open with nobody
    // checking it) and NO recovery notification goes out: telling people a
    // service "recovered" when it is still broken would be false. The check state
    // is reset so a re-enabled monitor starts a fresh evaluation.
    if (input.enabled === false) {
      const current = await this.db
        .selectFrom('monitors')
        .select(['id', 'organization_id', 'enabled', 'type'])
        .where('id', '=', id)
        .where('organization_id', '=', organizationId)
        .executeTakeFirst();
      if (current?.enabled) {
        if (current.type === 'domain') {
          // Unlike a down service, an expiry page can be resolved: it is raised again on resume.
          const monitor = await this.getMonitor(id, organizationId);
          const channels = await notificationChannelsService.getMonitorChannels(id);
          if (monitor) await queueOnCallResolve(this.db, monitor, channels.map((c) => c.id));
        }
        await this.resolveMonitorIncident({ id, organizationId }, new Date(), 'manual');
        await this.db
          .updateTable('monitor_status')
          // A resumed domain monitor announces its phase again, and a renewal since then.
          .set({
            incident_id: null,
            consecutive_failures: 0,
            expiry_state: sql<string>`expiry_state || '{"paused": true}'::jsonb`,
            expiry_notice: null,
          })
          .where('monitor_id', '=', id)
          .execute();
      }
    }

    // A resumed domain monitor is checked at once, not at the end of its interval.
    if (input.enabled === true) {
      await this.db
        .updateTable('monitor_status')
        .set({ last_checked_at: null })
        .where('monitor_id', 'in', (eb) =>
          eb
            .selectFrom('monitors')
            .select('id')
            .where('id', '=', id)
            .where('organization_id', '=', organizationId)
            .where('type', '=', 'domain')
            .where('enabled', '=', false)
        )
        .execute();
    }

    // What a domain monitor announced belongs to its old domain or thresholds.
    const before =
      input.target !== undefined || input.checkConfig !== undefined
        ? await this.getMonitor(id, organizationId)
        : null;

    const row = await this.db
      .updateTable('monitors')
      .set({
        ...(input.name !== undefined && { name: input.name }),
        ...(input.target !== undefined && { target: input.target }),
        ...(input.intervalSeconds !== undefined && { interval_seconds: input.intervalSeconds }),
        ...(input.timeoutSeconds !== undefined && { timeout_seconds: input.timeoutSeconds }),
        ...(input.gracePeriodSeconds !== undefined && { grace_period_seconds: input.gracePeriodSeconds }),
        ...(input.failureThreshold !== undefined && { failure_threshold: input.failureThreshold }),
        ...(input.autoResolve !== undefined && { auto_resolve: input.autoResolve }),
        ...(input.enabled !== undefined && { enabled: input.enabled }),
        ...(input.httpConfig !== undefined && { http_config: input.httpConfig ? (JSON.stringify(input.httpConfig) as unknown as null) : null }),
        ...(input.severity !== undefined && { severity: input.severity }),
        ...(input.displayName !== undefined && { display_name: input.displayName }),
        ...(input.groupName !== undefined && { group_name: input.groupName }),
        ...(input.displayOrder !== undefined && { display_order: input.displayOrder }),
        ...(input.showOnStatusPage !== undefined && { show_on_status_page: input.showOnStatusPage }),
        ...(input.checkConfig !== undefined && { check_config: input.checkConfig ? (JSON.stringify(input.checkConfig) as unknown as null) : null }),
        updated_at: new Date(),
      })
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .returningAll()
      .executeTakeFirst();

    if (!row) return null;
    if (before?.type === 'domain') await this.restartDomainCheck(before, row.target);
    return this.mapMonitor(row as unknown as MonitorWithStatusRow);
  }

  /**
   * A changed domain starts from nothing (its incident is closed and the
   * on-call alert resolved); any other change is evaluated on the next run.
   */
  private async restartDomainCheck(before: Monitor, target: string | null): Promise<void> {
    const moved = before.target !== target;
    if (moved) {
      const channels = await notificationChannelsService.getMonitorChannels(before.id);
      await queueOnCallResolve(this.db, before, channels.map((c) => c.id));
      await this.resolveMonitorIncident(before, new Date(), 'manual');
    }
    await this.db
      .updateTable('monitor_status')
      .set({
        last_checked_at: null,
        ...(moved && {
          status: 'unknown' as const,
          last_error_code: null,
          detail: null,
          incident_id: null,
          expiry_state: null,
          expiry_notice: null,
        }),
      })
      .where('monitor_id', '=', before.id)
      .execute();
  }

  async deleteMonitor(id: string, organizationId: string): Promise<void> {
    // Resolve the open incident (reason manual) before the monitor row goes away.
    // Scoped by organization: a monitor of another tenant resolves nothing.
    const existing = await this.db
      .selectFrom('monitors')
      .select('id')
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();
    if (existing) {
      await this.notifyManualRecovery(id, organizationId, 'deleted');
      await this.resolveMonitorIncident({ id, organizationId }, new Date(), 'manual');
    }

    await this.db.transaction().execute(async (trx) => {
      // A maintenance with no linked monitor pauses the whole project, and the
      // links go away with the monitor (ON DELETE CASCADE). A maintenance that
      // loses its last linked monitor here stops pausing checks instead, so it
      // never widens from some components to every monitor of the project.
      const linked = await trx
        .selectFrom('maintenance_monitors')
        .select('maintenance_id')
        .where('monitor_id', '=', id)
        .execute();
      const linkedIds = linked.map((r) => r.maintenance_id);
      if (linkedIds.length > 0) {
        // Row locks serialize concurrent deletes of the last two monitors.
        await trx
          .selectFrom('scheduled_maintenances')
          .select('id')
          .where('id', 'in', linkedIds)
          .where('organization_id', '=', organizationId)
          .forUpdate()
          .execute();
        await trx
          .updateTable('scheduled_maintenances')
          .set({ auto_update_status: false, updated_at: new Date() })
          .where('id', 'in', linkedIds)
          .where('organization_id', '=', organizationId)
          .where('auto_update_status', '=', true)
          .where(({ not, exists, selectFrom }) =>
            not(
              exists(
                selectFrom('maintenance_monitors')
                  .select('maintenance_monitors.monitor_id')
                  .whereRef('maintenance_monitors.maintenance_id', '=', 'scheduled_maintenances.id')
                  .where('maintenance_monitors.monitor_id', '!=', id),
              ),
            ),
          )
          .execute();
      }

      await trx
        .deleteFrom('monitors')
        .where('id', '=', id)
        .where('organization_id', '=', organizationId)
        .execute();
    });
  }

  // ============================================================================
  // HEARTBEAT
  // ============================================================================

  async recordHeartbeat(monitorId: string, organizationId: string, projectId?: string): Promise<void> {
    // A paused organization records no uptime results, pings included.
    await assertOrganizationActive(organizationId);

    let query = this.db
      .selectFrom('monitors')
      .select(['id', 'type', 'project_id'])
      .where('id', '=', monitorId)
      .where('organization_id', '=', organizationId)
      .where('type', '=', 'heartbeat')
      .where('enabled', '=', true);

    // A project-scoped API key may only ping monitors of its own project.
    if (projectId) {
      query = query.where('project_id', '=', projectId);
    }

    const monitor = await query.executeTakeFirst();

    if (!monitor) {
      throw new HeartbeatMonitorNotFoundError();
    }

    await this.db
      .insertInto('monitor_results')
      .values({
        time: new Date(),
        monitor_id: monitorId,
        organization_id: organizationId,
        project_id: monitor.project_id,
        status: 'up',
        is_heartbeat: true,
      })
      .execute();
  }

  // ============================================================================
  // RESULTS & UPTIME
  // ============================================================================

  async getRecentResults(monitorId: string, organizationId: string, limit = 50): Promise<MonitorResult[]> {
    const rows = await this.db
      .selectFrom('monitor_results')
      .select(['time', 'id', 'monitor_id', 'status', 'response_time_ms', 'status_code', 'error_code', 'is_heartbeat'])
      .where('monitor_id', '=', monitorId)
      .where('organization_id', '=', organizationId)
      .orderBy('time', 'desc')
      .limit(limit)
      .execute();

    return rows.map((r) => ({
      time: r.time as Date,
      id: r.id,
      monitorId: r.monitor_id,
      status: r.status as 'up' | 'down',
      responseTimeMs: r.response_time_ms,
      statusCode: r.status_code,
      errorCode: r.error_code,
      isHeartbeat: r.is_heartbeat,
    }));
  }

  async getUptimeHistory(monitorId: string, organizationId: string, days = 90): Promise<UptimeBucket[]> {
    const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);

    const rows = await this.db
      .selectFrom('monitor_uptime_daily')
      .select(['bucket', 'monitor_id', 'total_checks', 'successful_checks', 'uptime_pct'])
      .where('monitor_id', '=', monitorId)
      .where('organization_id', '=', organizationId)
      .where('bucket', '>=', since)
      .orderBy('bucket', 'asc')
      .execute();

    return rows.map((r) => ({
      bucket: r.bucket as Date,
      monitorId: r.monitor_id,
      totalChecks: r.total_checks,
      successfulChecks: r.successful_checks,
      uptimePct: r.uptime_pct ?? 0,
    }));
  }

  /** Uptime per window (24h, 7d, 30d, 90d). Null when the monitor is not in the organization. */
  getUptimeSummary(monitorId: string, organizationId: string) {
    return getUptimeSummary(monitorId, organizationId);
  }

  getResponseTimes(monitorId: string, organizationId: string, range: ResponseTimeRange) {
    return getResponseTimes(monitorId, organizationId, range);
  }

  getOutages(monitorId: string, organizationId: string, limit: number) {
    return getOutages(monitorId, organizationId, limit);
  }

  // ============================================================================
  // PUBLIC STATUS PAGE (no auth - scrubbed data)
  // ============================================================================

  async getProjectByOrgAndSlug(orgSlug: string, projectSlug: string) {
    // `?? null` must apply to the resolved row, not the Promise (which is never
    // nullish), so await first.
    const row = await this.db
      .selectFrom('projects')
      .innerJoin('organizations', 'organizations.id', 'projects.organization_id')
      .select([
        'projects.id',
        'projects.name',
        'projects.slug',
        'projects.organization_id',
        'projects.status_page_visibility',
        'projects.status_page_password_hash',
      ])
      .where('organizations.slug', '=', orgSlug)
      .where('projects.slug', '=', projectSlug)
      // Soft-deleted projects keep their slug, and may share it with an active one.
      .where('projects.deleted_at', 'is', null)
      .where('organizations.deleted_at', 'is', null)
      .executeTakeFirst();
    return row ?? null;
  }

  async getPublicStatus(projectSlug: string, verifiedProjectId?: string): Promise<PublicStatusPage | null> {
    // If the route already verified the project, use that ID directly to avoid TOCTOU
    let project: { id: string; name: string; slug: string; organization_id: string; status_page_visibility: string } | null = null;
    if (verifiedProjectId) {
      project = await this.db
        .selectFrom('projects')
        .select(['id', 'name', 'slug', 'organization_id', 'status_page_visibility'])
        .where('id', '=', verifiedProjectId)
        .executeTakeFirst() ?? null;
    } else {
      const row = await this.db
        .selectFrom('projects')
        .select(['id', 'name', 'slug', 'organization_id', 'status_page_visibility'])
        .where('slug', '=', projectSlug)
        .executeTakeFirst() ?? null;
      if (!row || row.status_page_visibility === 'disabled') return null;
      project = row;
    }

    if (!project) return null;
    const projectOrgId = project.organization_id;

    // Fetch monitors, incidents, and maintenances in parallel
    const now = new Date();
    const since90d = new Date(now.getTime() - 90 * 24 * 60 * 60 * 1000);

    const [statusConfig, monitorRowsResult, activeIncidentRows, recentIncidentRows, activeMaintenanceRows, upcomingMaintenanceRows] = await Promise.all([
      new StatusPageService(this.db).getConfig(project.id, projectOrgId),
      // Monitors
      this.db
        .selectFrom('monitors')
        .leftJoin('monitor_status', 'monitor_status.monitor_id', 'monitors.id')
        .select([
          'monitors.id',
          'monitors.name',
          'monitors.display_name',
          'monitors.group_name',
          'monitors.type',
          'monitor_status.status',
          'monitor_status.last_checked_at',
          'monitor_status.consecutive_failures',
          'monitor_status.last_error_code',
          'monitors.failure_threshold',
        ])
        .where('monitors.project_id', '=', project.id)
        .where('monitors.organization_id', '=', projectOrgId)
        .where('monitors.enabled', '=', true)
        .where('monitors.show_on_status_page', '=', true)
        .orderBy('monitors.display_order', 'asc')
        .orderBy('monitors.created_at', 'asc')
        .orderBy('monitors.id', 'asc')
        .execute(),
      // Active incidents (not resolved)
      this.db
        .selectFrom('status_incidents')
        .selectAll()
        .where('project_id', '=', project.id)
        .where('organization_id', '=', projectOrgId)
        .where('status', '!=', 'resolved')
        .orderBy('created_at', 'desc')
        .execute(),
      // Recently resolved incidents (last 90 days, capped)
      this.db
        .selectFrom('status_incidents')
        .selectAll()
        .where('project_id', '=', project.id)
        .where('organization_id', '=', projectOrgId)
        .where('status', '=', 'resolved')
        .where('resolved_at', '>=', since90d)
        .orderBy('resolved_at', 'desc')
        .limit(PUBLIC_RECENT_INCIDENTS_CAP)
        .execute(),
      // Active maintenances (in_progress)
      this.db
        .selectFrom('scheduled_maintenances')
        .selectAll()
        .where('project_id', '=', project.id)
        .where('organization_id', '=', projectOrgId)
        .where('status', '=', 'in_progress')
        .orderBy('scheduled_start', 'asc')
        .execute(),
      // Upcoming maintenances (scheduled, start within next 7 days)
      this.db
        .selectFrom('scheduled_maintenances')
        .selectAll()
        .where('project_id', '=', project.id)
        .where('organization_id', '=', projectOrgId)
        .where('status', '=', 'scheduled')
        .where('scheduled_end', '>', now)
        .where('scheduled_start', '<=', new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000))
        .orderBy('scheduled_start', 'asc')
        .execute(),
    ]);

    // Fetch incident updates for all active + recent incidents
    const allIncidentIds = [...activeIncidentRows, ...recentIncidentRows].map((i) => i.id);
    let updatesByIncident = new Map<string, { id: string; status: string; message: string; createdAt: string }[]>();
    if (allIncidentIds.length > 0) {
      const updateRows = await this.db
        .selectFrom('status_incident_updates')
        .selectAll()
        .where('incident_id', 'in', allIncidentIds)
        .orderBy('created_at', 'asc')
        .execute();
      for (const u of updateRows) {
        if (!updatesByIncident.has(u.incident_id)) updatesByIncident.set(u.incident_id, []);
        updatesByIncident.get(u.incident_id)!.push({
          id: u.id,
          status: u.status,
          message: u.message,
          createdAt: (u.created_at as Date).toISOString(),
        });
      }
    }

    // Affected components: public names of the enabled monitors linked to each
    // status update / maintenance, in the order shown on the page.
    const maintenanceIds = [...activeMaintenanceRows, ...upcomingMaintenanceRows].map((m) => m.id);
    const [incidentLinkRows, maintenanceLinkRows] = await Promise.all([
      allIncidentIds.length === 0
        ? Promise.resolve([] as { owner_id: string; name: string; display_name: string | null }[])
        : this.db
            .selectFrom('status_incident_monitors')
            .innerJoin('monitors', 'monitors.id', 'status_incident_monitors.monitor_id')
            .select([
              'status_incident_monitors.incident_id as owner_id',
              'monitors.name',
              'monitors.display_name',
            ])
            .where('status_incident_monitors.incident_id', 'in', allIncidentIds)
            .where('monitors.project_id', '=', project.id)
            .where('monitors.organization_id', '=', projectOrgId)
            .where('monitors.enabled', '=', true)
            .where('monitors.show_on_status_page', '=', true)
            .orderBy('monitors.display_order', 'asc')
            .orderBy('monitors.created_at', 'asc')
            .orderBy('monitors.id', 'asc')
            .execute(),
      maintenanceIds.length === 0
        ? Promise.resolve([] as { owner_id: string; name: string; display_name: string | null }[])
        : this.db
            .selectFrom('maintenance_monitors')
            .innerJoin('monitors', 'monitors.id', 'maintenance_monitors.monitor_id')
            .select([
              'maintenance_monitors.maintenance_id as owner_id',
              'monitors.name',
              'monitors.display_name',
            ])
            .where('maintenance_monitors.maintenance_id', 'in', maintenanceIds)
            .where('monitors.project_id', '=', project.id)
            .where('monitors.organization_id', '=', projectOrgId)
            .where('monitors.enabled', '=', true)
            .where('monitors.show_on_status_page', '=', true)
            .orderBy('monitors.display_order', 'asc')
            .orderBy('monitors.created_at', 'asc')
            .orderBy('monitors.id', 'asc')
            .execute(),
    ]);
    const groupNames = (rows: { owner_id: string; name: string; display_name: string | null }[]) => {
      const map = new Map<string, string[]>();
      for (const r of rows) {
        const list = map.get(r.owner_id) ?? [];
        list.push(r.display_name ?? r.name);
        map.set(r.owner_id, list);
      }
      return map;
    };
    const incidentComponents = groupNames(incidentLinkRows);
    const maintenanceComponents = groupNames(maintenanceLinkRows);

    const mapIncident = (row: typeof activeIncidentRows[0]): PublicStatusIncident => ({
      id: row.id,
      title: row.title,
      status: row.status,
      severity: row.severity,
      createdAt: (row.created_at as Date).toISOString(),
      resolvedAt: row.resolved_at ? (row.resolved_at as Date).toISOString() : null,
      updates: updatesByIncident.get(row.id) ?? [],
      affectedComponents: incidentComponents.get(row.id) ?? [],
    });

    const mapMaintenance = (row: typeof activeMaintenanceRows[0]): PublicMaintenance => ({
      id: row.id,
      title: row.title,
      description: row.description,
      status: row.status,
      scheduledStart: (row.scheduled_start as Date).toISOString(),
      scheduledEnd: (row.scheduled_end as Date).toISOString(),
      affectedComponents: maintenanceComponents.get(row.id) ?? [],
    });

    // Build monitors with uptime
    let monitors: PublicMonitorStatus[] = [];
    if (monitorRowsResult.length > 0) {
      const monitorIds = monitorRowsResult.map((m) => m.id);
      const uptimeRows = await this.db
        .selectFrom('monitor_uptime_daily')
        .select(['bucket', 'monitor_id', 'uptime_pct', 'total_checks'])
        .where('monitor_id', 'in', monitorIds)
        .where('organization_id', '=', projectOrgId)
        .where('bucket', '>=', since90d)
        .where('total_checks', '>', 0)
        .orderBy('bucket', 'asc')
        .execute();

      const uptimeByMonitor = new Map<string, { bucket: string; uptimePct: number; totalChecks: number }[]>();
      for (const row of uptimeRows) {
        const id = row.monitor_id;
        if (!uptimeByMonitor.has(id)) uptimeByMonitor.set(id, []);
        uptimeByMonitor.get(id)!.push({
          bucket: (row.bucket as Date).toISOString(),
          uptimePct: Number(row.uptime_pct ?? 0),
          totalChecks: Number(row.total_checks),
        });
      }

      monitors = monitorRowsResult.map((m) => ({
        name: m.display_name ?? m.name,
        ...(statusConfig.showMonitorTypes ? { type: m.type } : {}),
        groupName: m.group_name ?? null,
        status: publicComponentStatus({
          status: m.status ?? null,
          consecutiveFailures: m.consecutive_failures ?? null,
          failureThreshold: m.failure_threshold,
          lastErrorCode: m.last_error_code ?? null,
        }),
        uptimeHistory: uptimeByMonitor.get(m.id) ?? [],
        // A domain has an expiry, not an uptime.
        ...(m.type === 'domain' ? { hasUptime: false as const } : {}),
      }));
    }

    const overallStatus = computeOverallStatus({
      componentStatuses: monitors.map((m) => m.status),
      openIncidents: activeIncidentRows.length,
      activeMaintenances: activeMaintenanceRows.length,
    });

    return {
      projectName: project.name,
      projectSlug: project.slug,
      title: statusConfig.title,
      description: statusConfig.description,
      logoUrl: statusConfig.logoUrl,
      accentColor: statusConfig.accentColor,
      showMonitorTypes: statusConfig.showMonitorTypes,
      subscriptionsEnabled: project.status_page_visibility === 'public' && isSmtpConfigured(),
      historyDays: PUBLIC_HISTORY_DAYS,
      overallStatus,
      monitors,
      activeIncidents: activeIncidentRows.map(mapIncident),
      recentIncidents: recentIncidentRows.map(mapIncident),
      activeMaintenances: activeMaintenanceRows.map(mapMaintenance),
      upcomingMaintenances: upcomingMaintenanceRows.map(mapMaintenance),
      lastUpdated: now.toISOString(),
    };
  }

  // ============================================================================
  // WORKER: run all due checks
  // ============================================================================

  /** Every due check but the domain ones, which have their own run. */
  async runAllDueChecks(): Promise<void> {
    const due = await this.findDueMonitors(false);

    // Process in batches of MAX_CONCURRENT_CHECKS
    for (let i = 0; i < due.length; i += MAX_CONCURRENT_CHECKS) {
      const batch = due.slice(i, i + MAX_CONCURRENT_CHECKS);
      await Promise.allSettled(
        batch.map((row) => this.runCheck(this.mapMonitor(row as MonitorWithStatusRow)))
      );
    }
  }

  /**
   * Domain lookups are slow and rate limited, so they run apart and never delay
   * a probe. A run still going makes this one do nothing.
   */
  async runDueDomainChecks(): Promise<void> {
    if (this.domainRunActive) return;
    this.domainRunActive = true;
    try {
      // Announcements a restart or a failed write left behind.
      await flushExpiryNotices(this.db).catch((err) =>
        console.error('[MonitorService] Failed to send pending domain notices:', err)
      );
      const due = takeTurns(await this.findDueMonitors(true), MAX_DOMAIN_CHECKS_PER_RUN);
      await mapWithConcurrency(due, DOMAIN_CHECK_CONCURRENCY, (row) =>
        this.runCheck(this.mapMonitor(row as MonitorWithStatusRow)).catch((err) =>
          console.error('[MonitorService] Domain check failed:', err)
        )
      );
    } finally {
      this.domainRunActive = false;
    }
  }

  /** Enabled monitors whose next check is due, of domain monitors or of all the others. */
  private async findDueMonitors(domains: boolean) {
    const now = new Date();

    // Projects / monitors under an active maintenance that pauses checks
    const paused = await maintenanceService.getPausedScope();

    // Find enabled monitors where next check is due
    const due = await this.db
      .selectFrom('monitors')
      // Only projects of the organization count.
      .innerJoin('projects', (join) =>
        join
          .onRef('projects.id', '=', 'monitors.project_id')
          .onRef('projects.organization_id', '=', 'monitors.organization_id')
      )
      .leftJoin('monitor_status', 'monitor_status.monitor_id', 'monitors.id')
      .selectAll('monitors')
      .select([
        'monitor_status.status',
        'monitor_status.consecutive_failures',
        'monitor_status.consecutive_successes',
        'monitor_status.last_checked_at',
        'monitor_status.last_status_change_at',
        'monitor_status.response_time_ms as ms_response_time_ms',
        'monitor_status.last_error_code',
        'monitor_status.incident_id',
        'monitor_status.detail as ms_detail',
        'monitor_status.updated_at as ms_updated_at',
      ])
      .where('monitors.enabled', '=', true)
      .where('monitors.type', domains ? '=' : '!=', 'domain')
      .where((eb) =>
        eb.or([
          eb('monitor_status.last_checked_at', 'is', null),
          eb(
            sql<Date>`monitor_status.last_checked_at + monitors.interval_seconds * interval '1 second'`,
            '<=',
            now
          ),
        ])
      )
      .execute();

    if (due.length === 0) return [];

    // Organizations may carry a floor on the check interval: read it once per
    // organization and drop monitors that are not yet due by the floor.
    const floors = new Map<string, number | null>();
    await Promise.all(
      [...new Set(due.map((row) => row.organization_id))].map(async (orgId) => {
        try {
          floors.set(orgId, await capabilities.getLimit(orgId, 'monitors.min_interval_seconds'));
        } catch (err) {
          // A failing lookup must not stall every other organization: that one
          // is checked by its own interval.
          console.error(`[MonitorService] Floor lookup failed for organization ${orgId}:`, err);
          floors.set(orgId, null);
        }
      })
    );

    // A paused organization (organization.active off) gets no checks at all: no
    // result rows, no status change, no notifications. Read once per organization
    // next to the floor; a failed lookup means "active".
    const inactiveOrgs = new Set<string>();
    await Promise.all(
      [...new Set(due.map((row) => row.organization_id))].map(async (orgId) => {
        try {
          if (!(await capabilities.has(orgId, 'organization.active'))) inactiveOrgs.add(orgId);
        } catch (err) {
          console.error(`[MonitorService] Active lookup failed for organization ${orgId}:`, err);
        }
      })
    );

    // Filter out monitors whose projects are under maintenance
    return due.filter(
      (row) =>
        !inactiveOrgs.has(row.organization_id) &&
        !paused.projectIds.has(row.project_id) &&
        !paused.monitorIds.has(row.id) &&
        isDueWithFloor(
          row.last_checked_at ? new Date(row.last_checked_at) : null,
          row.interval_seconds,
          floors.get(row.organization_id) ?? null,
          now
        )
    );
  }

  async runCheck(monitor: Monitor): Promise<void> {
    // Expiry is not up or down: no check result, no uptime, no failure count.
    if (monitor.type === 'domain') {
      await runDomainCheck(this.db, this.registry, monitor);
      return;
    }
    let result: CheckResult;
    const httpConfig: HttpConfig = (monitor.httpConfig as HttpConfig) ?? {};

    try {
      const allowPrivate = config.MONITOR_ALLOW_PRIVATE_TARGETS;
      if (monitor.type === 'http') {
        result = await runHttpCheck(monitor.target!, monitor.timeoutSeconds, httpConfig, allowPrivate, monitor.organizationId);
      } else if (monitor.type === 'tcp') {
        const { host, port } = parseTcpTarget(monitor.target!);
        result = await runTcpCheck(host, port, monitor.timeoutSeconds, allowPrivate);
      } else if (monitor.type === 'ssl') {
        const { host, port } = parseHostPort(monitor.target!, 443);
        const sslConfig = monitor.checkConfig as SslCheckConfig | null;
        result = await runSslCheck(host, port, monitor.timeoutSeconds, sslConfig?.warnDays ?? 14, allowPrivate);
      } else if (monitor.type === 'dns') {
        const dnsConfig = monitor.checkConfig as DnsCheckConfig | null;
        result = await runDnsCheck(
          monitor.target!,
          dnsConfig?.recordType ?? 'A',
          dnsConfig?.expectedValue,
          monitor.timeoutSeconds,
          undefined,
          allowPrivate
        );
      } else if (monitor.type === 'log_heartbeat') {
        const graceSeconds = monitor.gracePeriodSeconds ?? Math.round(monitor.intervalSeconds * 1.5);
        result = await runLogHeartbeatCheck(monitor.target!, monitor.projectId, graceSeconds, reservoir);
      } else {
        // Ping-based heartbeat: client POSTs to the heartbeat endpoint
        result = await runHeartbeatCheck(monitor.id, monitor.intervalSeconds, this.db);
      }
    } catch (err) {
      // It is still due, so the next run makes it.
      if (err instanceof CheckNotDoneError) return;
      result = { status: 'down', responseTimeMs: null, statusCode: null, errorCode: 'unexpected' };
    }

    // Ping heartbeat 'up' results are recorded by the endpoint, not the worker.
    const skipWrite = monitor.type === 'heartbeat' && result.status === 'up';

    if (!skipWrite) {
      await this.db
        .insertInto('monitor_results')
        .values({
          time: new Date(),
          monitor_id: monitor.id,
          organization_id: monitor.organizationId,
          project_id: monitor.projectId,
          status: result.status,
          response_time_ms: result.responseTimeMs,
          status_code: result.statusCode,
          error_code: result.errorCode,
          is_heartbeat: false,
        })
        .execute();
    }

    // Use the status data we already fetched (avoids redundant DB read)
    await this.processCheckResult(monitor, result, monitor.status ?? null);
  }

  // ============================================================================
  // STATE MACHINE
  // ============================================================================

  private async processCheckResult(
    monitor: Monitor,
    result: CheckResult,
    currentStatusData: MonitorCurrentStatus | null
  ): Promise<void> {
    // Older monitors (or ones whose status row was manually removed) may
    // arrive here without a preloaded status. Re-read from DB and, if still
    // missing, insert a default row so the state machine can proceed instead
    // of silently dropping the check.
    if (!currentStatusData) {
      const row = await this.db
        .selectFrom('monitor_status')
        .selectAll()
        .where('monitor_id', '=', monitor.id)
        .executeTakeFirst();

      if (row) {
        currentStatusData = {
          monitorId: row.monitor_id,
          status: (row.status ?? 'unknown') as MonitorCurrentStatus['status'],
          consecutiveFailures: row.consecutive_failures ?? 0,
          consecutiveSuccesses: row.consecutive_successes ?? 0,
          lastCheckedAt: row.last_checked_at ?? null,
          lastStatusChangeAt: row.last_status_change_at ?? null,
          responseTimeMs: row.response_time_ms ?? null,
          lastErrorCode: row.last_error_code ?? null,
          incidentId: row.incident_id ?? null,
          detail: parseJsonObject(row.detail),
          updatedAt: row.updated_at,
        };
      } else {
        await this.db
          .insertInto('monitor_status')
          .values({
            monitor_id: monitor.id,
            status: 'unknown',
            consecutive_failures: 0,
            consecutive_successes: 0,
          })
          .execute();
        currentStatusData = {
          monitorId: monitor.id,
          status: 'unknown',
          consecutiveFailures: 0,
          consecutiveSuccesses: 0,
          lastCheckedAt: null,
          lastStatusChangeAt: null,
          responseTimeMs: null,
          lastErrorCode: null,
          incidentId: null,
          detail: null,
          updatedAt: new Date(),
        };
      }
    }

    const prevConsecutiveFailures = currentStatusData.consecutiveFailures;
    const prevStatus = currentStatusData.status as 'up' | 'down' | 'unknown';
    const now = new Date();
    const detailJson = result.detail ? (JSON.stringify(result.detail) as unknown as null) : null;

    if (result.status === 'down') {
      const newFailures = prevConsecutiveFailures + 1;
      const statusChanged = prevStatus !== 'down';

      await this.db
        .updateTable('monitor_status')
        .set({
          status: 'down',
          consecutive_failures: newFailures,
          consecutive_successes: 0,
          last_checked_at: now,
          last_status_change_at: statusChanged ? now : currentStatusData.lastStatusChangeAt,
          last_error_code: result.errorCode,
          response_time_ms: result.responseTimeMs,
          detail: detailJson,
          updated_at: now,
        })
        .where('monitor_id', '=', monitor.id)
        .execute();

      // Send notification when failure threshold is first reached.
      // Use atomic guard to prevent duplicate notifications under concurrent checks.
      if (
        newFailures >= monitor.failureThreshold &&
        prevConsecutiveFailures < monitor.failureThreshold
      ) {
        // One incident per outage: opened exactly at the threshold crossing, never
        // on further failures. A failing incidents service must not break the loop.
        const incidentId = await this.openMonitorIncident(monitor, result, newFailures, now);
        if (incidentId) {
          await this.db
            .updateTable('monitor_status')
            .set({ incident_id: incidentId })
            .where('monitor_id', '=', monitor.id)
            .execute();
        }
        await this.notifyMonitorDown(monitor, result, newFailures, incidentId);
      }

      if (statusChanged) {
        console.log(`[MonitorService] Monitor "${monitor.name}" (${monitor.id}) is DOWN - ${result.errorCode ?? 'unknown error'}`);
      }
    } else {
      const newSuccesses = (currentStatusData.consecutiveSuccesses ?? 0) + 1;
      const statusChanged = prevStatus !== 'up';

      // A recovery only counts as one when the outage was ever reported, i.e. the
      // failure threshold was reached (otherwise no down notice or incident exists).
      const outageReported =
        prevStatus === 'down' && prevConsecutiveFailures >= monitor.failureThreshold;

      // Resolve the incident on recovery when auto-resolve is on. When the resolve
      // call fails the incident id is kept so the UI still links to the open incident.
      let clearIncidentId = false;
      if (outageReported && monitor.autoResolve) {
        clearIncidentId = await this.resolveMonitorIncident(monitor, now, 'recovered');
      }

      await this.db
        .updateTable('monitor_status')
        .set({
          ...(clearIncidentId && { incident_id: null }),
          status: 'up',
          consecutive_failures: 0,
          consecutive_successes: newSuccesses,
          last_checked_at: now,
          last_status_change_at: statusChanged ? now : currentStatusData.lastStatusChangeAt,
          last_error_code: null,
          response_time_ms: result.responseTimeMs,
          detail: detailJson,
          updated_at: now,
        })
        .where('monitor_id', '=', monitor.id)
        .execute();

      // Send recovery notification when transitioning from down → up
      if (outageReported) {
        await this.notifyMonitorRecovered(
          monitor,
          currentStatusData.lastStatusChangeAt,
          currentStatusData.incidentId
        );
      }

      if (statusChanged) {
        console.log(`[MonitorService] Monitor "${monitor.name}" (${monitor.id}) is UP - recovered after ${prevConsecutiveFailures} failures`);
      }
    }
  }

  /**
   * Open (or refresh) the shared incident for this outage. Returns the incident id,
   * or null when the incidents service failed; the check loop carries on either way.
   */
  private async openMonitorIncident(
    monitor: Monitor,
    result: CheckResult,
    consecutiveFailures: number,
    occurredAt: Date
  ): Promise<string | null> {
    const label = monitor.displayName ?? monitor.name;
    try {
      const { incident } = await incidentsService.openOrUpdateFromSource({
        organizationId: monitor.organizationId,
        projectId: monitor.projectId,
        source: 'monitor',
        sourceId: monitor.id,
        title: `Monitor down: ${label}`,
        description: `${label} is not responding${result.errorCode ? ` (${result.errorCode})` : ''}`,
        severity: monitor.severity,
        occurredAt,
        metadata: {
          monitorId: monitor.id,
          monitorName: monitor.name,
          monitorType: monitor.type,
          target: monitor.target,
          errorCode: result.errorCode,
          statusCode: result.statusCode,
          responseTimeMs: result.responseTimeMs,
          consecutiveFailures,
          link: `/dashboard/uptime/${monitor.id}`,
        },
      });
      return incident.id;
    } catch (err) {
      this.logIncidentFailure(`open incident for monitor ${monitor.id}`, err);
      return null;
    }
  }

  /**
   * Resolve the monitor's active incident. Returns true when the call succeeded
   * (also when there was nothing to resolve), false when the service failed.
   */
  private async resolveMonitorIncident(
    monitor: Pick<Monitor, 'id' | 'organizationId'>,
    resolvedAt: Date,
    reason: 'recovered' | 'manual'
  ): Promise<boolean> {
    try {
      await incidentsService.resolveFromSource({
        organizationId: monitor.organizationId,
        source: 'monitor',
        sourceId: monitor.id,
        resolvedAt,
        reason,
      });
      return true;
    } catch (err) {
      this.logIncidentFailure(`resolve incident for monitor ${monitor.id}`, err);
      return false;
    }
  }

  private logIncidentFailure(action: string, err: unknown): void {
    console.error('[MonitorService] Failed to %s:', action, err);
    if (isInternalLoggingEnabled()) {
      hub.captureLog('error', `Failed to ${action}`, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async notifyMonitorDown(
    monitor: Monitor,
    result: CheckResult,
    consecutiveFailures: number,
    incidentId: string | null = null
  ): Promise<void> {
    try {
      await monitorNotificationQueue.add('monitor-down', {
        monitorId: monitor.id,
        monitorName: monitor.name,
        organizationId: monitor.organizationId,
        projectId: monitor.projectId,
        status: 'down',
        severity: monitor.severity,
        target: monitor.target,
        errorCode: result.errorCode,
        responseTimeMs: result.responseTimeMs,
        consecutiveFailures,
        incidentId,
      });
      console.log(`[MonitorService] Queued down notification for monitor "${monitor.name}"`);
    } catch (err) {
      console.error(`[MonitorService] Failed to queue down notification for monitor ${monitor.id}:`, err);
    }
  }

  /**
   * A user deleted a monitor: when its outage had been reported
   * (down at or past the failure threshold) queue the recovery job so the
   * "up" webhook and the PagerDuty resolve go out. The monitor's channels are
   * snapshotted because a delete removes the links before the job runs.
   * Never throws.
   */
  private async notifyManualRecovery(
    monitorId: string,
    organizationId: string,
    reason: 'disabled' | 'deleted'
  ): Promise<void> {
    try {
      const monitor = await this.getMonitor(monitorId, organizationId);
      if (monitor?.type === 'domain') {
        // Never down: only an on-call alert may be open, and it is resolved.
        const paged = await notificationChannelsService.getMonitorChannels(monitorId);
        await queueOnCallResolve(this.db, monitor, paged.map((c) => c.id));
        return;
      }
      const status = monitor?.status;
      if (!monitor || !status) return;
      if (status.status !== 'down' || status.consecutiveFailures < monitor.failureThreshold) return;

      const channels = await notificationChannelsService.getMonitorChannels(monitorId);
      await this.notifyMonitorRecovered(monitor, status.lastStatusChangeAt, status.incidentId, {
        resolvedBy: reason,
        channelIds: channels.length > 0 ? channels.map((c) => c.id) : undefined,
      });
    } catch (err) {
      console.error('[MonitorService] Failed to queue recovery for %s monitor %s:', reason, monitorId, err);
    }
  }

  private async notifyMonitorRecovered(
    monitor: Monitor,
    downtimeStart: Date | null,
    incidentId: string | null = null,
    manual: { resolvedBy: 'disabled' | 'deleted'; channelIds?: string[] } | null = null
  ): Promise<void> {
    try {
      let downtimeDuration: string | null = null;
      if (downtimeStart) {
        const ms = Date.now() - downtimeStart.getTime();
        const seconds = Math.floor(ms / 1000);
        if (seconds < 60) downtimeDuration = `${seconds}s`;
        else if (seconds < 3600) downtimeDuration = `${Math.floor(seconds / 60)}m`;
        else downtimeDuration = `${Math.floor(seconds / 3600)}h ${Math.floor((seconds % 3600) / 60)}m`;
      }

      await monitorNotificationQueue.add('monitor-recovered', {
        monitorId: monitor.id,
        monitorName: monitor.name,
        organizationId: monitor.organizationId,
        projectId: monitor.projectId,
        status: 'up',
        severity: monitor.severity,
        target: monitor.target,
        downtimeDuration,
        incidentId,
        ...(manual ? { resolvedBy: manual.resolvedBy, channelIds: manual.channelIds } : {}),
      });
      console.log(`[MonitorService] Queued recovery notification for monitor "${monitor.name}"`);
    } catch (err) {
      console.error(`[MonitorService] Failed to queue recovery notification for monitor ${monitor.id}:`, err);
    }
  }

  // ============================================================================
  // MAPPERS
  // ============================================================================

  private mapMonitor(row: MonitorWithStatusRow): Monitor {
    const hasStatus = row.status !== undefined || row.consecutive_failures !== undefined;
    return {
      id: row.id,
      organizationId: row.organization_id,
      projectId: row.project_id,
      name: row.name,
      type: row.type as Monitor['type'],
      target: row.target,
      intervalSeconds: row.interval_seconds,
      timeoutSeconds: row.timeout_seconds,
      gracePeriodSeconds: row.grace_period_seconds ?? null,
      failureThreshold: row.failure_threshold,
      autoResolve: row.auto_resolve,
      enabled: row.enabled,
      httpConfig: row.http_config ? (typeof row.http_config === 'string' ? JSON.parse(row.http_config) : row.http_config) : null,
      severity: (row.severity ?? 'high') as Severity,
      displayName: row.display_name ?? null,
      groupName: row.group_name ?? null,
      displayOrder: row.display_order ?? 0,
      showOnStatusPage: row.show_on_status_page ?? true,
      checkConfig: parseJsonObject(row.check_config) as Monitor['checkConfig'],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      status: hasStatus
        ? {
            monitorId: row.id,
            status: (row.status ?? 'unknown') as MonitorCurrentStatus['status'],
            consecutiveFailures: row.consecutive_failures ?? 0,
            consecutiveSuccesses: row.consecutive_successes ?? 0,
            lastCheckedAt: row.last_checked_at ?? null,
            lastStatusChangeAt: row.last_status_change_at ?? null,
            responseTimeMs: row.ms_response_time_ms ?? null,
            lastErrorCode: row.last_error_code ?? null,
            incidentId: row.incident_id ?? null,
            detail: parseJsonObject(row.ms_detail),
            updatedAt: row.ms_updated_at ?? row.updated_at,
          }
        : undefined,
    };
  }
}
