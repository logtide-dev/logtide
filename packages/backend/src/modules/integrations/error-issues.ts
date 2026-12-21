/**
 * The issue of an error group: draft, creation, link and state.
 *
 * One error has at most one issue. The row is taken before the tracker is
 * called; when the call gives no clear answer the row stays `needs_check` and
 * only a person can try again.
 */
import { randomUUID } from 'node:crypto';
import { db } from '../../database/index.js';
import { config } from '../../config/index.js';
import type { ErrorGroupIssue } from '@logtide/shared';
import { auditLogService } from '../audit-log/service.js';
import { isStale, toIssue, STALE_CREATING_MS, type IssueRow } from './issue-rows.js';
import { buildIssueDraft } from './issue-text.js';
import { IntegrationError, integrationsService, type Connection } from './service.js';
import { PROVIDER_NAMES, TRACKERS } from './trackers/index.js';
import type { CreateResult, IssueRef, Provider } from './types.js';

export const STATE_REFRESH_MS = 5 * 60_000;

export interface IssueDraft {
  /** null when the project has no destination. */
  destination: {
    integrationId: string;
    integrationName: string;
    provider: Provider;
    destinationId: string;
    name: string;
    issueTypeName: string | null;
    labels: string[];
    /** null when the tracker cannot tell, or did not. */
    isPublic: boolean | null;
    needsReconnect: boolean;
  } | null;
  title: string;
  body: string;
}

export interface CreateIssueInput {
  title: string;
  body: string;
  /** What the person was shown: a change since then stops the creation. */
  integrationId: string;
  destinationId: string;
  labels: string[];
  /** Asked by a person after an unclear outcome. */
  retry: boolean;
}

export type CreateOutcome =
  | { kind: 'created'; issue: ErrorGroupIssue }
  | { kind: 'rejected'; error: string }
  | { kind: 'unknown'; error: string; issue: ErrorGroupIssue };

const EXISTS = 'This error already has an issue, or one is being created';

export class ErrorIssuesService {
  private async group(organizationId: string, groupId: string) {
    const group = await db
      .selectFrom('error_groups')
      .selectAll()
      .where('id', '=', groupId)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();
    if (!group) throw new IntegrationError(404, 'Error group not found');
    return group;
  }

  private row(organizationId: string, groupId: string): Promise<IssueRow | undefined> {
    return db
      .selectFrom('error_group_issues')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('error_group_id', '=', groupId)
      .executeTakeFirst();
  }

  private destination(organizationId: string, projectId: string | null) {
    if (!projectId) return Promise.resolve(undefined);
    return db
      .selectFrom('project_issue_destinations')
      .innerJoin('issue_integrations', 'issue_integrations.id', 'project_issue_destinations.integration_id')
      .select([
        'project_issue_destinations.integration_id',
        'project_issue_destinations.destination_id',
        'project_issue_destinations.destination_name',
        'project_issue_destinations.issue_type_id',
        'project_issue_destinations.issue_type_name',
        'project_issue_destinations.labels',
        'issue_integrations.name as integration_name',
        'issue_integrations.provider',
        'issue_integrations.status',
      ])
      .where('project_issue_destinations.project_id', '=', projectId)
      .where('project_issue_destinations.organization_id', '=', organizationId)
      .where('issue_integrations.organization_id', '=', organizationId)
      .executeTakeFirst();
  }

  /** The stack of the latest event: frames only, which carry no message or data. */
  private async latestStack(organizationId: string, projectId: string | null, fingerprint: string): Promise<string[]> {
    const exception = await db
      .selectFrom('exceptions')
      .select(['id', 'raw_stack_trace', 'frame_count'])
      .where('organization_id', '=', organizationId)
      .where('fingerprint', '=', fingerprint)
      .where((eb) => (projectId === null ? eb('project_id', 'is', null) : eb('project_id', '=', projectId)))
      .orderBy('created_at', 'desc')
      .limit(1)
      .executeTakeFirst();
    if (!exception) return [];

    const frames = await db
      .selectFrom('stack_frames')
      .selectAll()
      .where('exception_id', '=', exception.id)
      .orderBy('frame_index', 'asc')
      .limit(30)
      .execute();
    if (frames.length === 0) return exception.raw_stack_trace.split('\n').slice(0, 30);

    return frames.map((frame) => {
      const file = frame.original_file ?? frame.file_path;
      const line = frame.original_line ?? frame.line_number;
      const column = frame.original_column ?? frame.column_number;
      const where = [file, line, line === null ? null : column].filter((part) => part !== null).join(':');
      return `at ${frame.original_function ?? frame.function_name ?? '<anonymous>'} (${where})`;
    });
  }

  async draft(organizationId: string, groupId: string): Promise<IssueDraft> {
    const group = await this.group(organizationId, groupId);
    const target = await this.destination(organizationId, group.project_id);

    let destination: IssueDraft['destination'] = null;
    if (target) {
      let isPublic: boolean | null = null;
      let needsReconnect = target.status === 'reconnect';
      if (!needsReconnect) {
        try {
          const connection = await integrationsService.connect(organizationId, target.integration_id);
          const now = await integrationsService.read(connection, () =>
            connection.tracker.getDestination(connection.credentials, target.destination_id)
          );
          isPublic = now?.isPublic ?? null;
        } catch (error) {
          if (!(error instanceof IntegrationError)) throw error;
          needsReconnect = error.details?.reconnect === true;
        }
      }
      destination = {
        integrationId: target.integration_id,
        integrationName: target.integration_name,
        provider: target.provider,
        destinationId: target.destination_id,
        name: target.destination_name,
        issueTypeName: target.issue_type_name,
        labels: target.labels,
        isPublic,
        needsReconnect,
      };
    }

    const base = config.FRONTEND_URL?.replace(/\/+$/, '');
    const text = buildIssueDraft({
      type: group.exception_type,
      message: group.exception_message,
      firstSeen: new Date(group.first_seen),
      lastSeen: new Date(group.last_seen),
      occurrences: Number(group.occurrence_count),
      services: group.affected_services ?? [],
      stack: await this.latestStack(organizationId, group.project_id, group.fingerprint),
      url: base ? `${base}/dashboard/errors/${group.id}` : null,
    });
    return { destination, ...text };
  }

  /** Take the row. Only the request that gets a claim may call the tracker. */
  private async claim(
    organizationId: string,
    groupId: string,
    userId: string,
    values: { integration_id: string; provider: Provider; destination_name: string },
    retry: boolean
  ): Promise<{ id: string; claim: string }> {
    const claim = randomUUID();
    const fresh = { ...values, state: 'creating' as const, claim, created_by: userId, updated_at: new Date() };
    const inserted = await db
      .insertInto('error_group_issues')
      .values({ organization_id: organizationId, error_group_id: groupId, ...fresh })
      .onConflict((oc) => oc.columns(['organization_id', 'error_group_id']).doNothing())
      .returning('id')
      .executeTakeFirst();
    if (inserted) return { id: inserted.id, claim };

    if (retry) {
      const taken = await db
        .updateTable('error_group_issues')
        .set(fresh)
        .where('organization_id', '=', organizationId)
        .where('error_group_id', '=', groupId)
        .where((eb) =>
          eb.or([
            eb('state', '=', 'needs_check'),
            eb.and([eb('state', '=', 'creating'), eb('updated_at', '<', new Date(Date.now() - STALE_CREATING_MS))]),
          ])
        )
        .returning('id')
        .executeTakeFirst();
      if (taken) return { id: taken.id, claim };
    }
    const existing = await this.row(organizationId, groupId);
    throw new IntegrationError(409, EXISTS, existing ? { issue: toIssue(existing) } : undefined);
  }

  async create(organizationId: string, userId: string, groupId: string, input: CreateIssueInput): Promise<CreateOutcome> {
    const group = await this.group(organizationId, groupId);
    const target = await this.destination(organizationId, group.project_id);
    if (!target) throw new IntegrationError(409, 'This project has no issue destination');
    const unchanged =
      target.integration_id === input.integrationId &&
      target.destination_id === input.destinationId &&
      JSON.stringify(target.labels) === JSON.stringify(input.labels);
    if (!unchanged) {
      throw new IntegrationError(409, 'The destination of this project changed. Review the issue again.', {
        destinationChanged: true,
      });
    }
    // Everything that can fail on our side is read before the row is taken.
    const connection = await integrationsService.connect(organizationId, target.integration_id);
    if (connection.row.status === 'reconnect') {
      throw new IntegrationError(409, `Reconnect ${PROVIDER_NAMES[target.provider]} in Settings, Integrations.`, {
        reconnect: true,
      });
    }
    const retried = input.retry && !!(await this.row(organizationId, groupId));
    const taken = await this.claim(
      organizationId,
      groupId,
      userId,
      { integration_id: target.integration_id, provider: target.provider, destination_name: target.destination_name },
      input.retry
    );

    let result: CreateResult;
    try {
      result = await connection.tracker.createIssue(
        connection.credentials,
        {
          id: target.destination_id,
          name: target.destination_name,
          issueTypeId: target.issue_type_id ?? undefined,
        },
        { title: input.title, body: input.body, labels: input.labels }
      );
    } catch {
      result = { ok: false, kind: 'unknown', detail: 'The request to the tracker failed' };
    }
    return this.settle(organizationId, groupId, connection, taken, result, retried);
  }

  private async settle(
    organizationId: string,
    groupId: string,
    connection: Connection,
    taken: { id: string; claim: string },
    result: CreateResult,
    retried: boolean
  ): Promise<CreateOutcome> {
    const audit = (ok: boolean, metadata: Record<string, unknown>) =>
      auditLogService.record({
        action: ok ? 'errorgroup.issue_created' : 'errorgroup.issue_failed',
        target: { type: 'error_group', id: groupId },
        outcome: ok ? 'success' : 'failure',
        organizationId,
        metadata: { integrationId: connection.row.id, provider: connection.row.provider, ...metadata },
      });
    const update = (changes: Partial<Pick<IssueRow, 'state' | 'issue_key' | 'issue_url' | 'issue_scope' | 'issue_state'>>) =>
      db
        .updateTable('error_group_issues')
        .set({ ...changes, updated_at: new Date() })
        .where('id', '=', taken.id)
        .where('organization_id', '=', organizationId)
        .where('claim', '=', taken.claim)
        .returningAll()
        .executeTakeFirst();

    if (result.ok) {
      const row = await update({
        state: 'linked',
        issue_key: result.ref.key,
        issue_url: result.ref.url,
        issue_scope: result.ref.scope,
        issue_state: 'open',
      });
      await audit(true, { issue: result.ref.key });
      const issue: ErrorGroupIssue = row
        ? toIssue(row)
        : {
            state: 'linked',
            provider: connection.row.provider,
            destinationName: null,
            key: result.ref.key,
            url: result.ref.url,
            issueState: 'open',
          };
      return { kind: 'created', issue };
    }

    // The row first: nothing else that can fail may leave it `creating`.
    let row: IssueRow | undefined;
    if (result.kind === 'rejected' && !retried) {
      await db
        .deleteFrom('error_group_issues')
        .where('id', '=', taken.id)
        .where('organization_id', '=', organizationId)
        .where('claim', '=', taken.claim)
        .execute();
    } else {
      // A refused retry says nothing about the attempt before it: keep the row.
      row = await update({ state: 'needs_check' });
    }
    await audit(false, { outcome: result.kind });
    if (result.unauthorized) await integrationsService.markReconnect(connection);
    if (result.kind === 'rejected') return { kind: 'rejected', error: result.detail };
    return {
      kind: 'unknown',
      error: result.detail,
      issue: row
        ? toIssue(row)
        : { state: 'needs_check', provider: connection.row.provider, destinationName: null, key: null, url: null, issueState: null },
    };
  }

  /** The issue of a group, reading its state again at most every five minutes. */
  async get(organizationId: string, groupId: string): Promise<ErrorGroupIssue | null> {
    await this.group(organizationId, groupId);
    const row = await this.row(organizationId, groupId);
    if (!row) return null;
    if (row.state !== 'linked' || !row.integration_id) return toIssue(row);

    // Taking the timestamp first lets one request in five minutes ask.
    const due = await db
      .updateTable('error_group_issues')
      .set({ state_checked_at: new Date() })
      .where('id', '=', row.id)
      .where('organization_id', '=', organizationId)
      .where((eb) =>
        eb.or([
          eb('state_checked_at', 'is', null),
          eb('state_checked_at', '<', new Date(Date.now() - STATE_REFRESH_MS)),
        ])
      )
      .returning('id')
      .executeTakeFirst();
    if (!due) return toIssue(row);

    try {
      const connection = await integrationsService.connect(organizationId, row.integration_id);
      if (connection.row.status === 'reconnect') return toIssue(row);
      const ref: IssueRef = { key: row.issue_key!, url: row.issue_url!, scope: row.issue_scope! };
      const found = await integrationsService.read(connection, () => connection.tracker.getIssue(connection.credentials, ref));
      if (!found) return toIssue(row);
      await db
        .updateTable('error_group_issues')
        .set({ issue_state: found.state })
        .where('id', '=', row.id)
        .where('organization_id', '=', organizationId)
        .execute();
      return toIssue({ ...row, issue_state: found.state });
    } catch (error) {
      // The last known state is better than a page that does not open.
      console.warn('Could not read an issue state:', error instanceof Error ? error.message : 'unknown error');
      return toIssue(row);
    }
  }

  /** The connected tracker that can read the issue at this address. */
  private async resolve(organizationId: string, projectId: string | null, url: string) {
    const integrations = await integrationsService.list(organizationId);
    const target = await this.destination(organizationId, projectId);
    // The project's own tracker first.
    integrations.sort((a, b) => Number(b.id === target?.integration_id) - Number(a.id === target?.integration_id));

    for (const integration of integrations) {
      if (integration.status !== 'ok') continue;
      const ref = TRACKERS[integration.provider].parseUrl(url);
      if (!ref) continue;
      if (integration.provider === 'jira' && new URL(ref.url).host !== integration.site) continue;
      try {
        const connection = await integrationsService.connect(organizationId, integration.id);
        const found = await integrationsService.read(connection, () => connection.tracker.getIssue(connection.credentials, ref));
        if (found) return { integrationId: integration.id, provider: integration.provider, ref, state: found.state };
      } catch (error) {
        if (!(error instanceof IntegrationError)) throw error;
      }
    }
    throw new IntegrationError(400, 'No connected tracker can read an issue at this link');
  }

  /** Link an issue that already exists, also to settle an unclear outcome. */
  async link(organizationId: string, userId: string, groupId: string, url: string): Promise<ErrorGroupIssue> {
    const group = await this.group(organizationId, groupId);
    const before = await this.row(organizationId, groupId);
    if (before && toIssue(before).state !== 'needs_check') throw new IntegrationError(409, EXISTS, { issue: toIssue(before) });

    const found = await this.resolve(organizationId, group.project_id, url);
    const values = {
      integration_id: found.integrationId,
      provider: found.provider,
      state: 'linked' as const,
      // A new claim: an attempt still running no longer owns the row.
      claim: randomUUID(),
      destination_name: null,
      issue_key: found.ref.key,
      issue_url: found.ref.url,
      issue_scope: found.ref.scope,
      issue_state: found.state,
      state_checked_at: new Date(),
      updated_at: new Date(),
    };
    const row = await db
      .insertInto('error_group_issues')
      .values({ organization_id: organizationId, error_group_id: groupId, created_by: userId, ...values })
      .onConflict((oc) =>
        oc
          .columns(['organization_id', 'error_group_id'])
          .doUpdateSet(values)
          .where((eb) =>
            eb.or([
              eb('error_group_issues.state', '=', 'needs_check'),
              eb.and([
                eb('error_group_issues.state', '=', 'creating'),
                eb('error_group_issues.updated_at', '<', new Date(Date.now() - STALE_CREATING_MS)),
              ]),
            ])
          )
      )
      .returningAll()
      .executeTakeFirst();
    if (!row) throw new IntegrationError(409, EXISTS);
    await auditLogService.record({
      action: 'errorgroup.issue_linked',
      target: { type: 'error_group', id: groupId },
      organizationId,
      metadata: { integrationId: found.integrationId, provider: found.provider, issue: found.ref.key },
    });
    return toIssue(row);
  }

  async unlink(organizationId: string, groupId: string): Promise<void> {
    await this.group(organizationId, groupId);
    const row = await this.row(organizationId, groupId);
    if (!row) throw new IntegrationError(404, 'This error has no issue');
    if (row.state === 'creating' && !isStale(row)) throw new IntegrationError(409, 'The issue is still being created');
    const removed = await db
      .deleteFrom('error_group_issues')
      .where('id', '=', row.id)
      .where('organization_id', '=', organizationId)
      .where('claim', '=', row.claim)
      .returning('id')
      .executeTakeFirst();
    if (!removed) throw new IntegrationError(409, 'The issue changed, reload the page');
    await auditLogService.record({
      action: 'errorgroup.issue_unlinked',
      target: { type: 'error_group', id: groupId },
      organizationId,
      metadata: { provider: row.provider, issue: row.issue_key },
    });
  }
}

export const errorIssuesService = new ErrorIssuesService();
