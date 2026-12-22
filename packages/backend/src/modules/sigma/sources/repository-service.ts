/** Git repositories of rules: what owners and admins connect, change and remove. */

import { randomUUID } from 'node:crypto';
import type { SigmaRepository, SigmaRuleState, SourceUpdateMode } from '@logtide/shared';
import { assertWithinLimit, withLimitLock } from '../../../capabilities/index.js';
import { context } from '@logtide/shared/context';
import { db } from '../../../database/connection.js';
import { ruleManagementService } from '../rule-management-service.js';
import { isClaimed, staleBefore, type SourceRow } from './claims.js';
import { encryptionAvailable, openCredentials, sealCredentials } from './credentials.js';
import { SourceRequestError } from './request-error.js';
import { lookAgain, requestCheck } from './runs.js';
import { statusOf } from './status.js';

const NO_KEY =
  'Set LOGTIDE_ENCRYPTION_KEY to connect a private repository: the token is stored encrypted, never as it is.';
const BUSY = 'The repository is being synchronized. Try again when it has finished.';

export interface NewRepository {
  name: string;
  url: string;
  branch?: string | null;
  folder?: string;
  projectId?: string | null;
  username?: string | null;
  token?: string | null;
  updateMode?: SourceUpdateMode;
  initialState?: SigmaRuleState;
}

/** `token` null takes the token away; left out, it stays. The same for the others. */
export interface RepositoryChanges extends Partial<NewRepository> {
  enabled?: boolean;
  /** Stay on a commit, or null to follow the branch again. */
  pinnedCommit?: string | null;
}

async function findRow(organizationId: string, id: string): Promise<SourceRow> {
  const row = await db
    .selectFrom('sigma_repositories')
    .selectAll()
    .where('id', '=', id)
    .where('organization_id', '=', organizationId)
    .where('kind', '=', 'git')
    .executeTakeFirst();
  if (!row) throw new SourceRequestError(404, 'Repository not found');
  return row;
}

async function toView(row: SourceRow): Promise<SigmaRepository> {
  const credentials = openCredentials(row);
  return {
    ...(await statusOf(row)),
    id: row.id,
    name: row.name,
    url: row.url!,
    branch: row.branch,
    folder: row.folder,
    projectId: row.project_id,
    enabled: row.enabled,
    credentials:
      credentials === null
        ? null
        : credentials === 'unreadable'
          ? { username: null, readable: false }
          : { username: credentials.username, readable: true },
    currentCommit: row.current_commit,
    pinnedCommit: row.pinned_commit,
    createdAt: new Date(row.created_at).toISOString(),
  };
}

async function assertProject(organizationId: string, projectId: string | null | undefined): Promise<void> {
  if (!projectId) return;
  const project = await db
    .selectFrom('projects')
    .select('id')
    .where('id', '=', projectId)
    .where('organization_id', '=', organizationId)
    .executeTakeFirst();
  if (!project) throw new SourceRequestError(400, 'Project not found in this organization');
}

const isDuplicate = (error: unknown) => (error as { code?: string } | null)?.code === '23505';
const DUPLICATE = 'This repository is already connected with the same branch and folder';

export class RepositoryService {
  async list(organizationId: string): Promise<SigmaRepository[]> {
    const rows = await db
      .selectFrom('sigma_repositories')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .where('kind', '=', 'git')
      .orderBy('created_at')
      .execute();
    return Promise.all(rows.map(toView));
  }

  async get(organizationId: string, id: string): Promise<SigmaRepository> {
    return toView(await findRow(organizationId, id));
  }

  /** The first synchronization starts within seconds, in the worker. */
  async create(organizationId: string, userId: string, input: NewRepository): Promise<SigmaRepository> {
    if (input.token && !encryptionAvailable()) throw new SourceRequestError(400, NO_KEY);
    await assertProject(organizationId, input.projectId);
    const id = randomUUID();
    return withLimitLock(organizationId, 'sigma.repositories.max', async () => {
      const { count } = await db
        .selectFrom('sigma_repositories')
        .select((eb) => eb.fn.countAll<string>().as('count'))
        .where('organization_id', '=', organizationId)
        .where('kind', '=', 'git')
        .executeTakeFirstOrThrow();
      await context.runAsSystem('sigma:repository-limit-check', () =>
        context.with({ organizationId }, () => assertWithinLimit('sigma.repositories.max', Number(count)))
      );
      try {
        const row = await db
          .insertInto('sigma_repositories')
          .values({
            id,
            organization_id: organizationId,
            project_id: input.projectId ?? null,
            kind: 'git',
            name: input.name,
            url: input.url,
            branch: input.branch ?? null,
            folder: input.folder ?? '',
            token: input.token ? sealCredentials(organizationId, id, { username: input.username ?? null, token: input.token }) : null,
            update_mode: input.updateMode ?? 'auto',
            initial_state: input.initialState ?? 'test',
            next_check_at: new Date(),
            created_by: userId,
          })
          .returningAll()
          .executeTakeFirstOrThrow();
        return toView(row);
      } catch (error) {
        if (isDuplicate(error)) throw new SourceRequestError(409, DUPLICATE);
        throw error;
      }
    });
  }

  async update(organizationId: string, id: string, input: RepositoryChanges): Promise<SigmaRepository> {
    const row = await findRow(organizationId, id);
    if (input.projectId !== undefined) await assertProject(organizationId, input.projectId);

    const moved = input.url !== undefined && input.url !== row.url;
    const elsewhere =
      moved ||
      (input.branch !== undefined && input.branch !== row.branch) ||
      (input.folder !== undefined && input.folder !== row.folder) ||
      (input.pinnedCommit !== undefined && input.pinnedCommit !== row.pinned_commit);
    const resumed = input.enabled === true && !row.enabled;
    const newMode = input.updateMode !== undefined && input.updateMode !== row.update_mode;
    const token = this.tokenAfter(row, input);

    const changes = {
      updated_at: new Date(),
      ...(input.name !== undefined ? { name: input.name } : {}),
      ...(input.url !== undefined ? { url: input.url } : {}),
      ...(input.branch !== undefined ? { branch: input.branch } : {}),
      ...(input.folder !== undefined ? { folder: input.folder } : {}),
      ...(input.projectId !== undefined ? { project_id: input.projectId } : {}),
      ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
      ...(input.updateMode !== undefined ? { update_mode: input.updateMode } : {}),
      ...(input.initialState !== undefined ? { initial_state: input.initialState } : {}),
      ...(token !== undefined ? { token } : {}),
      // A commit of the old address means nothing at the new one.
      ...(input.pinnedCommit !== undefined ? { pinned_commit: input.pinnedCommit } : moved ? { pinned_commit: null } : {}),
      // Read again from the start: the commit is the same, what is taken from it is not.
      ...(elsewhere ? { current_commit: null } : {}),
      ...(elsewhere || resumed || newMode || token !== undefined ? { next_check_at: new Date() } : {}),
    };
    let updated: SourceRow | undefined;
    try {
      updated = await db
        .updateTable('sigma_repositories')
        .set(changes)
        .where('id', '=', id)
        .where('organization_id', '=', organizationId)
        .where((eb) => eb.or([eb('claimed_at', 'is', null), eb('claimed_at', '<=', staleBefore(new Date()))]))
        .returningAll()
        .executeTakeFirst();
    } catch (error) {
      if (isDuplicate(error)) throw new SourceRequestError(409, DUPLICATE);
      throw error;
    }
    if (!updated) throw new SourceRequestError(409, BUSY);
    if (elsewhere || newMode) await lookAgain(updated);
    if (input.projectId !== undefined && input.projectId !== row.project_id) {
      await db
        .updateTable('sigma_rules')
        .set({ project_id: input.projectId, updated_at: new Date() })
        .where('organization_id', '=', organizationId)
        .where('repository_id', '=', id)
        .execute();
    }
    return toView(updated);
  }

  /** The sealed token after a change, undefined when it stays as it is. */
  private tokenAfter(row: SourceRow, input: RepositoryChanges): string | null | undefined {
    if (input.token === null) return null;
    if (input.token) {
      if (!encryptionAvailable()) throw new SourceRequestError(400, NO_KEY);
      const saved = openCredentials(row);
      const username = input.username !== undefined ? input.username : saved && saved !== 'unreadable' ? saved.username : null;
      return sealCredentials(row.organization_id, row.id, { username, token: input.token });
    }
    if (!row.token) {
      if (input.username) throw new SourceRequestError(400, 'A user name needs a token');
      return undefined;
    }
    // Never to a server it was not entered for: whoever can change the address could read it there.
    if (input.url !== undefined && new URL(input.url).origin !== new URL(row.url!).origin) {
      throw new SourceRequestError(400, 'The address is on another server. Enter the token for it, or remove the saved one.');
    }
    if (input.username === undefined) return undefined;
    const saved = openCredentials(row);
    if (saved === null || saved === 'unreadable') throw new SourceRequestError(400, 'The saved token cannot be read. Enter it again.');
    return sealCredentials(row.organization_id, row.id, { username: input.username, token: saved.token });
  }

  /** Asks the worker for a synchronization now. What was dismissed is proposed again. */
  async requestSync(organizationId: string, id: string): Promise<void> {
    const row = await findRow(organizationId, id);
    if (!row.enabled) throw new SourceRequestError(409, 'The repository is paused. Resume it first.');
    if (isClaimed(row)) return;
    await requestCheck(row);
  }

  /**
   * Its rules stay, as rules of the organization that can be edited, or are
   * deleted with it when that is what was asked.
   */
  async remove(organizationId: string, id: string, rules: 'keep' | 'delete'): Promise<{ name: string; rules: number }> {
    const row = await findRow(organizationId, id);
    if (isClaimed(row)) throw new SourceRequestError(409, BUSY);
    const own = await db
      .selectFrom('sigma_rules')
      .select('id')
      .where('organization_id', '=', organizationId)
      .where('repository_id', '=', id)
      .execute();
    if (rules === 'delete') {
      const ids = own.map((rule) => rule.id);
      if (ids.length > 0) await ruleManagementService.deleteMany(organizationId, ids, { withRepository: true });
    }
    await db.transaction().execute(async (trx) => {
      await trx
        .updateTable('sigma_rules')
        .set({
          repository_id: null, repository_path: null, repository_position: 0, repository_commit: null,
          source_hash: null, source_removed_at: null,
        })
        .where('organization_id', '=', organizationId)
        .where('repository_id', '=', id)
        .execute();
      await trx.deleteFrom('sigma_repositories').where('id', '=', id).where('organization_id', '=', organizationId).execute();
    });
    return { name: row.name, rules: own.length };
  }
}

export const repositoryService = new RepositoryService();
