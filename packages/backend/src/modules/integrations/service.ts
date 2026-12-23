/**
 * Connected issue trackers and where each project sends its issues. A token is
 * sealed before it is stored and is never part of anything returned from here.
 */
import { randomUUID } from 'node:crypto';
import { db } from '../../database/index.js';
import { encryptionAvailable, openSecret, sealSecret } from '../../utils/secret-box.js';
import { auditLogService } from '../audit-log/service.js';
import { notificationsService } from '../notifications/service.js';
import { PROVIDER_NAMES, TRACKERS } from './trackers/index.js';
import { jiraSiteOf } from './trackers/jira.js';
import { TrackerError, type Credentials, type IssueTracker, type Provider, type VerifyResult } from './types.js';

export const NO_KEY_MESSAGE =
  'Connecting an issue tracker needs an encryption key. Set LOGTIDE_ENCRYPTION_KEY (32 random bytes in base64, for example from "openssl rand -base64 32") on the backend and the worker, then restart them.';

export const MAX_INTEGRATIONS = 20;

export class IntegrationError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'IntegrationError';
  }
}

/** What the person typed: the secret and, for some trackers, where and who. */
export interface CredentialsInput {
  provider: Provider;
  token?: string;
  apiKey?: string;
  site?: string;
  email?: string;
}

export interface IntegrationView {
  id: string;
  provider: Provider;
  name: string;
  account: string;
  status: 'ok' | 'reconnect';
  site?: string;
  email?: string;
  createdAt: Date;
}

export interface ProjectDestinationView {
  projectId: string;
  integrationId: string;
  destinationId: string;
  destinationName: string;
  issueTypeId: string | null;
  issueTypeName: string | null;
  labels: string[];
}

interface IntegrationRow {
  id: string;
  organization_id: string;
  provider: Provider;
  name: string;
  account: string;
  config: Record<string, unknown>;
  secret: string;
  status: 'ok' | 'reconnect';
  paused_until: Date | null;
  created_at: Date;
}

export interface Connection {
  row: IntegrationRow;
  tracker: IssueTracker<any>;
  credentials: Credentials;
}

const RECONNECT = (provider: Provider) => `Reconnect ${PROVIDER_NAMES[provider]} in Settings, Integrations.`;

const trackerFor = (provider: Provider): IssueTracker<any> => TRACKERS[provider];

/** A token or address as typed: printable ASCII only, it ends up in a header. */
function clean(value: unknown, label: string): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!/^[\x21-\x7e]{1,1000}$/.test(text)) throw new IntegrationError(400, `${label} is missing or contains invalid characters`);
  return text;
}

function toCredentials(input: CredentialsInput): Credentials {
  switch (input.provider) {
    case 'github':
      return { provider: 'github', token: clean(input.token, 'The token') };
    case 'linear':
      return { provider: 'linear', apiKey: clean(input.apiKey, 'The API key') };
    case 'jira': {
      const site = jiraSiteOf(input.site ?? '');
      if (!site) throw new IntegrationError(400, 'Enter your Jira Cloud site, like https://yourcompany.atlassian.net');
      return {
        provider: 'jira',
        site,
        email: clean(input.email, 'The email'),
        token: clean(input.token, 'The API token'),
      };
    }
  }
}

const secretOf = (c: Credentials): string => (c.provider === 'linear' ? c.apiKey : c.token);

function storedConfig(c: Credentials): Record<string, unknown> {
  return c.provider === 'jira' ? { site: c.site, email: c.email, auth: c.auth, cloudId: c.cloudId } : {};
}

/** What the sealed token is bound to: it does not open anywhere else. */
function tokenContext(organizationId: string, rowId: string) {
  return { organizationId, rowId, field: 'token' };
}

function openRow(row: IntegrationRow): Credentials | null {
  const opened = openSecret(row.secret, tokenContext(row.organization_id, row.id));
  if (!opened.ok) return null;
  if (row.provider === 'linear') return { provider: 'linear', apiKey: opened.value };
  if (row.provider === 'github') return { provider: 'github', token: opened.value };
  return { ...(row.config as object), provider: 'jira', token: opened.value } as Credentials;
}

async function verified(c: Credentials): Promise<Extract<VerifyResult, { ok: true }>> {
  const result = await trackerFor(c.provider).verify(c);
  if (!result.ok) throw new IntegrationError(400, result.detail, { reason: result.reason });
  return result;
}

function toView(row: IntegrationRow): IntegrationView {
  const { site, email } = row.config as { site?: string; email?: string };
  return {
    id: row.id,
    provider: row.provider,
    name: row.name,
    account: row.account,
    status: row.status === 'ok' && openRow(row) ? 'ok' : 'reconnect',
    ...(row.provider === 'jira' ? { site, email } : {}),
    createdAt: row.created_at,
  };
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === '23505';
}

export class IntegrationsService {
  private async row(organizationId: string, id: string): Promise<IntegrationRow> {
    const row = await db
      .selectFrom('issue_integrations')
      .selectAll()
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();
    if (!row) throw new IntegrationError(404, 'Integration not found');
    return row as IntegrationRow;
  }

  async list(organizationId: string): Promise<IntegrationView[]> {
    const rows = await db
      .selectFrom('issue_integrations')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .orderBy('created_at', 'asc')
      .execute();
    return (rows as IntegrationRow[]).map(toView);
  }

  async create(
    organizationId: string,
    userId: string,
    input: { name: string; credentials: CredentialsInput }
  ): Promise<IntegrationView> {
    if (!encryptionAvailable()) throw new IntegrationError(400, NO_KEY_MESSAGE);
    const credentials = toCredentials(input.credentials);
    const { count } = await db
      .selectFrom('issue_integrations')
      .select((eb) => eb.fn.countAll<string>().as('count'))
      .where('organization_id', '=', organizationId)
      .executeTakeFirstOrThrow();
    if (Number(count) >= MAX_INTEGRATIONS) {
      throw new IntegrationError(400, `An organization can connect up to ${MAX_INTEGRATIONS} trackers`);
    }

    const result = await verified(credentials);
    const full = credentials.provider === 'jira' ? { ...credentials, auth: result.auth, cloudId: result.cloudId } : credentials;
    const id = randomUUID();
    try {
      const row = await db
        .insertInto('issue_integrations')
        .values({
          id,
          organization_id: organizationId,
          provider: full.provider,
          name: input.name,
          account: result.account,
          config: storedConfig(full),
          secret: sealSecret(secretOf(full), tokenContext(organizationId, id)),
          created_by: userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await auditLogService.record({
        action: 'integration.created',
        target: { type: 'integration', id },
        organizationId,
        metadata: { name: input.name, provider: full.provider },
      });
      return toView(row as IntegrationRow);
    } catch (error) {
      if (isUniqueViolation(error)) throw new IntegrationError(409, 'An integration with this name already exists');
      throw error;
    }
  }

  /** Rename, or connect again with a new token. The provider and Jira site never change. */
  async update(
    organizationId: string,
    id: string,
    input: { name?: string; credentials?: Omit<CredentialsInput, 'provider' | 'site'> }
  ): Promise<IntegrationView> {
    const row = await this.row(organizationId, id);
    const changes: Record<string, unknown> = { updated_at: new Date() };
    if (input.name) changes.name = input.name;

    if (input.credentials) {
      if (!encryptionAvailable()) throw new IntegrationError(400, NO_KEY_MESSAGE);
      const { site, email } = row.config as { site?: string; email?: string };
      const credentials = toCredentials({
        ...input.credentials,
        provider: row.provider,
        site,
        email: input.credentials.email ?? email,
      });
      const result = await verified(credentials);
      const full = credentials.provider === 'jira' ? { ...credentials, auth: result.auth, cloudId: result.cloudId } : credentials;
      changes.account = result.account;
      changes.config = storedConfig(full);
      changes.secret = sealSecret(secretOf(full), tokenContext(organizationId, id));
      changes.status = 'ok';
    }

    try {
      const updated = await db
        .updateTable('issue_integrations')
        .set(changes)
        .where('id', '=', id)
        .where('organization_id', '=', organizationId)
        .returningAll()
        .executeTakeFirst();
      if (!updated) throw new IntegrationError(404, 'Integration not found');
      await auditLogService.record({
        action: 'integration.updated',
        target: { type: 'integration', id },
        organizationId,
        metadata: { name: updated.name, provider: row.provider, reconnected: !!input.credentials },
      });
      return toView(updated as IntegrationRow);
    } catch (error) {
      if (isUniqueViolation(error)) throw new IntegrationError(409, 'An integration with this name already exists');
      throw error;
    }
  }

  async remove(organizationId: string, id: string): Promise<void> {
    const row = await this.row(organizationId, id);
    await db.deleteFrom('issue_integrations').where('id', '=', id).where('organization_id', '=', organizationId).execute();
    await auditLogService.record({
      action: 'integration.deleted',
      target: { type: 'integration', id },
      organizationId,
      metadata: { name: row.name, provider: row.provider },
    });
  }

  /** The tracker and its credentials, ready to use. */
  async connect(organizationId: string, id: string): Promise<Connection> {
    const row = await this.row(organizationId, id);
    const credentials = openRow(row);
    if (!credentials) throw new IntegrationError(409, RECONNECT(row.provider), { reconnect: true });
    return { row, tracker: trackerFor(row.provider), credentials };
  }

  /**
   * The tracker refused the token. Admins hear about it once. A refusal of a
   * token that has been replaced since says nothing about the new one.
   */
  async markReconnect(connection: Connection): Promise<void> {
    const { id, organization_id: organizationId, secret } = connection.row;
    const row = await db
      .updateTable('issue_integrations')
      .set({ status: 'reconnect', updated_at: new Date() })
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .where('status', '=', 'ok')
      .where('secret', '=', secret)
      .returning(['name', 'provider'])
      .executeTakeFirst();
    if (!row) return;

    await auditLogService.record({
      action: 'integration.reconnect_required',
      target: { type: 'integration', id },
      organizationId,
      metadata: { name: row.name, provider: row.provider },
    });
    const admins = await db
      .selectFrom('organization_members')
      .select('user_id')
      .where('organization_id', '=', organizationId)
      .where('role', 'in', ['owner', 'admin'])
      .execute();
    for (const admin of admins) {
      await notificationsService.createNotification({
        userId: admin.user_id,
        type: 'system',
        title: `Reconnect ${PROVIDER_NAMES[row.provider]}`,
        message: `${PROVIDER_NAMES[row.provider]} rejected the token of "${row.name}". Reconnect it in Settings, Integrations.`,
        organizationId,
        metadata: { integrationId: id },
      });
    }
  }

  /** The tracker asked to be left alone: nothing refreshes by itself until then. */
  async pause(connection: Connection, waitMs: number): Promise<void> {
    await db
      .updateTable('issue_integrations')
      .set({ paused_until: new Date(Date.now() + waitMs) })
      .where('id', '=', connection.row.id)
      .where('organization_id', '=', connection.row.organization_id)
      .execute();
  }

  /** Run a read against a tracker, turning its failures into answers. */
  async read<T>(connection: Connection, work: () => Promise<T>): Promise<T> {
    try {
      return await work();
    } catch (error) {
      if (!(error instanceof TrackerError)) throw error;
      if (error.kind === 'rate_limited' && error.retryAfterMs) await this.pause(connection, error.retryAfterMs);
      if (error.kind === 'unauthorized') {
        await this.markReconnect(connection);
        throw new IntegrationError(409, RECONNECT(connection.row.provider), { reconnect: true });
      }
      throw new IntegrationError(502, error.message);
    }
  }

  async searchDestinations(organizationId: string, id: string, search: string) {
    const connection = await this.connect(organizationId, id);
    return this.read(connection, () => connection.tracker.listDestinations(connection.credentials, search));
  }

  async listIssueTypes(organizationId: string, id: string, destinationId: string) {
    const connection = await this.connect(organizationId, id);
    const { tracker, credentials } = connection;
    if (!tracker.listIssueTypes) return [];
    return this.read(connection, () => tracker.listIssueTypes!(credentials, destinationId));
  }

  async listProjectDestinations(organizationId: string): Promise<ProjectDestinationView[]> {
    const rows = await db
      .selectFrom('project_issue_destinations')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .execute();
    return rows.map((r) => ({
      projectId: r.project_id,
      integrationId: r.integration_id,
      destinationId: r.destination_id,
      destinationName: r.destination_name,
      issueTypeId: r.issue_type_id,
      issueTypeName: r.issue_type_name,
      labels: r.labels,
    }));
  }

  private async assertProject(organizationId: string, projectId: string): Promise<void> {
    const project = await db
      .selectFrom('projects')
      .select('id')
      .where('id', '=', projectId)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();
    if (!project) throw new IntegrationError(404, 'Project not found');
  }

  async setProjectDestination(
    organizationId: string,
    projectId: string,
    input: { integrationId: string; destinationId: string; issueTypeId?: string; labels: string[] }
  ): Promise<ProjectDestinationView> {
    await this.assertProject(organizationId, projectId);
    const connection = await this.connect(organizationId, input.integrationId);
    // The name stored and shown is the tracker's, not the client's.
    const destination = await this.read(connection, () =>
      connection.tracker.getDestination(connection.credentials, input.destinationId)
    );
    if (!destination) throw new IntegrationError(400, 'This destination cannot be found, or the token cannot see it');
    const { tracker, credentials } = connection;
    if (tracker.canCreate && !(await this.read(connection, () => tracker.canCreate!(credentials, destination.id)))) {
      throw new IntegrationError(400, `The token can see ${destination.name} but cannot create issues in it`);
    }

    let issueType: { id: string; name: string } | undefined;
    if (connection.row.provider === 'jira') {
      const types = await this.listIssueTypes(organizationId, input.integrationId, destination.id);
      issueType = types.find((t) => t.id === input.issueTypeId);
      if (!issueType) throw new IntegrationError(400, 'Choose an issue type of this Jira project');
      if (input.labels.some((label) => /\s/.test(label))) {
        throw new IntegrationError(400, 'Jira labels cannot contain spaces');
      }
    }

    const values = {
      organization_id: organizationId,
      integration_id: input.integrationId,
      destination_id: destination.id,
      destination_name: destination.name,
      issue_type_id: issueType?.id ?? null,
      issue_type_name: issueType?.name ?? null,
      labels: input.labels,
      updated_at: new Date(),
    };
    await db
      .insertInto('project_issue_destinations')
      .values({ project_id: projectId, ...values })
      .onConflict((oc) => oc.column('project_id').doUpdateSet(values))
      .execute();
    await auditLogService.record({
      action: 'integration.destination_set',
      target: { type: 'project', id: projectId },
      organizationId,
      metadata: { integrationId: input.integrationId, destination: destination.name },
    });
    return {
      projectId,
      integrationId: input.integrationId,
      destinationId: destination.id,
      destinationName: destination.name,
      issueTypeId: values.issue_type_id,
      issueTypeName: values.issue_type_name,
      labels: input.labels,
    };
  }

  async removeProjectDestination(organizationId: string, projectId: string): Promise<void> {
    await this.assertProject(organizationId, projectId);
    const removed = await db
      .deleteFrom('project_issue_destinations')
      .where('project_id', '=', projectId)
      .where('organization_id', '=', organizationId)
      .returning('project_id')
      .executeTakeFirst();
    if (!removed) return;
    await auditLogService.record({
      action: 'integration.destination_removed',
      target: { type: 'project', id: projectId },
      organizationId,
    });
  }
}

export const integrationsService = new IntegrationsService();
