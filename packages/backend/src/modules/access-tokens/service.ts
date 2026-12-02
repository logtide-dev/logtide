import crypto from 'crypto';
import {
  ACCESS_TOKEN_PREFIX,
  type AccessTokenDto,
  type AccessTokenOwnerType,
  type AccessTokenScope,
} from '@logtide/shared';
import { db } from '../../database/connection.js';

/** Stored prefix length: "lta_" plus 6 hex chars. Identifies a token in the UI, never authenticates. */
export const ACCESS_TOKEN_STORED_PREFIX_LENGTH = 10;

export interface CreateAccessTokenParams {
  ownerType: AccessTokenOwnerType;
  organizationId: string | null;
  userId: string | null;
  createdBy: string | null;
  name: string;
  scopes: AccessTokenScope[];
  writeScopes?: AccessTokenScope[];
  allProjects: boolean;
  projectIds: string[];
  expiresAt: Date | null;
}

export interface VerifiedAccessToken {
  id: string;
  ownerType: AccessTokenOwnerType;
  organizationId: string | null;
  userId: string | null;
  scopes: AccessTokenScope[];
  writeScopes: AccessTokenScope[];
  allProjects: boolean;
}

export interface ReachableProject {
  id: string;
  name: string;
  organizationId: string;
}

interface TokenRow {
  id: string;
  name: string;
  token_prefix: string;
  owner_type: AccessTokenOwnerType;
  organization_id: string | null;
  scopes: string[];
  write_scopes: string[];
  all_projects: boolean;
  expires_at: Date | null;
  last_used_at: Date | null;
  created_at: Date;
  created_by: string | null;
}

const TOKEN_COLUMNS = [
  'id',
  'name',
  'token_prefix',
  'owner_type',
  'organization_id',
  'scopes',
  'write_scopes',
  'all_projects',
  'expires_at',
  'last_used_at',
  'created_at',
  'created_by',
] as const;

export class AccessTokensService {
  private static readonly LAST_USED_DEBOUNCE_MS = 60_000;
  private lastUsedWrites = new Map<string, number>();

  private hashToken(token: string): string {
    return crypto.createHash('sha256').update(token).digest('hex');
  }

  generateToken(): string {
    return `${ACCESS_TOKEN_PREFIX}${crypto.randomBytes(32).toString('hex')}`;
  }

  async create(input: CreateAccessTokenParams): Promise<{ token: string; record: AccessTokenDto }> {
    if (input.ownerType === 'organization' && (!input.organizationId || input.userId)) {
      throw new Error('Organization tokens require organizationId and no userId');
    }
    if (input.ownerType === 'user' && (!input.userId || input.organizationId)) {
      throw new Error('Personal tokens require userId and no organizationId');
    }

    const token = this.generateToken();
    const projectIds = input.allProjects ? [] : [...new Set(input.projectIds)];

    const id = await db.transaction().execute(async (trx) => {
      const row = await trx
        .insertInto('access_tokens')
        .values({
          name: input.name,
          token_hash: this.hashToken(token),
          token_prefix: token.slice(0, ACCESS_TOKEN_STORED_PREFIX_LENGTH),
          owner_type: input.ownerType,
          organization_id: input.organizationId,
          user_id: input.userId,
          created_by: input.createdBy,
          scopes: input.scopes,
          write_scopes: input.writeScopes ?? [],
          all_projects: input.allProjects,
          expires_at: input.expiresAt,
        })
        .returning('id')
        .executeTakeFirstOrThrow();

      if (projectIds.length > 0) {
        await trx
          .insertInto('access_token_projects')
          .values(projectIds.map((projectId) => ({ token_id: row.id, project_id: projectId })))
          .execute();
      }
      return row.id;
    });

    const row = await db
      .selectFrom('access_tokens')
      .select(TOKEN_COLUMNS)
      // tenant-scope-ok: row id was just inserted by this call
      .where('id', '=', id)
      .executeTakeFirstOrThrow();
    const [record] = await this.toDtos([row as TokenRow]);
    return { token, record };
  }

  async listForOrganization(organizationId: string): Promise<AccessTokenDto[]> {
    const rows = await db
      .selectFrom('access_tokens')
      .select(TOKEN_COLUMNS)
      .where('organization_id', '=', organizationId)
      .where('revoked_at', 'is', null)
      .orderBy('created_at', 'desc')
      .execute();
    return this.toDtos(rows as TokenRow[]);
  }

  async listForUser(userId: string): Promise<AccessTokenDto[]> {
    const rows = await db
      .selectFrom('access_tokens')
      .select(TOKEN_COLUMNS)
      // tenant-scope-ok: personal tokens have no organization, scoped by owner user_id
      .where('owner_type', '=', 'user')
      .where('user_id', '=', userId)
      .where('revoked_at', 'is', null)
      .orderBy('created_at', 'desc')
      .execute();
    return this.toDtos(rows as TokenRow[]);
  }

  async countForOrganization(organizationId: string): Promise<number> {
    const row = await db
      .selectFrom('access_tokens')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('organization_id', '=', organizationId)
      .where('revoked_at', 'is', null)
      // An expired token no longer authenticates, so it does not use up the limit.
      .where((eb) => eb.or([eb('expires_at', 'is', null), eb('expires_at', '>', new Date())]))
      .executeTakeFirst();
    return Number(row?.count ?? 0);
  }

  async revokeForOrganization(id: string, organizationId: string): Promise<boolean> {
    const result = await db
      .updateTable('access_tokens')
      .set({ revoked_at: new Date() })
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  async revokeForUser(id: string, userId: string): Promise<boolean> {
    const result = await db
      .updateTable('access_tokens')
      // tenant-scope-ok: personal tokens have no organization, scoped by id + owner user_id
      .set({ revoked_at: new Date() })
      .where('id', '=', id)
      .where('owner_type', '=', 'user')
      .where('user_id', '=', userId)
      .where('revoked_at', 'is', null)
      .executeTakeFirst();
    return Number(result.numUpdatedRows) > 0;
  }

  async verify(token: string): Promise<VerifiedAccessToken | null> {
    if (!token.startsWith(ACCESS_TOKEN_PREFIX)) return null;

    const row = await db
      .selectFrom('access_tokens')
      .select(['id', 'owner_type', 'organization_id', 'user_id', 'scopes', 'write_scopes', 'all_projects', 'expires_at', 'revoked_at'])
      // tenant-scope-ok: lookup by the SHA-256 of the bearer secret, which is the credential
      .where('token_hash', '=', this.hashToken(token))
      .executeTakeFirst();

    if (!row || row.revoked_at) return null;
    if (row.expires_at && row.expires_at.getTime() <= Date.now()) return null;

    if (row.owner_type === 'user') {
      if (!row.user_id) return null;
      const user = await db
        .selectFrom('users')
        .select('disabled')
        .where('id', '=', row.user_id)
        .executeTakeFirst();
      if (!user || user.disabled) return null;
    }

    this.touchLastUsed(row.id).catch(() => {});

    return {
      id: row.id,
      ownerType: row.owner_type,
      organizationId: row.organization_id,
      userId: row.user_id,
      scopes: row.scopes as AccessTokenScope[],
      writeScopes: row.write_scopes as AccessTokenScope[],
      allProjects: row.all_projects,
    };
  }

  async resolveProjects(t: VerifiedAccessToken): Promise<ReachableProject[]> {
    if (t.ownerType === 'organization') {
      if (!t.organizationId) return [];
      let query = db
        .selectFrom('projects')
        .select(['projects.id', 'projects.name', 'projects.organization_id'])
        .where('projects.organization_id', '=', t.organizationId)
        .where('projects.deleted_at', 'is', null);
      if (!t.allProjects) {
        query = query.where(
          'projects.id',
          'in',
          db.selectFrom('access_token_projects').select('project_id').where('token_id', '=', t.id),
        );
      }
      const rows = await query.orderBy('projects.name', 'asc').execute();
      return rows.map((r) => ({ id: r.id, name: r.name, organizationId: r.organization_id }));
    }

    if (!t.userId) return [];
    let query = db
      .selectFrom('projects')
      .innerJoin('organization_members', 'organization_members.organization_id', 'projects.organization_id')
      .select(['projects.id', 'projects.name', 'projects.organization_id'])
      .where('organization_members.user_id', '=', t.userId)
      .where('projects.deleted_at', 'is', null);
    if (!t.allProjects) {
      query = query.where(
        'projects.id',
        'in',
        db.selectFrom('access_token_projects').select('project_id').where('token_id', '=', t.id),
      );
    }
    const rows = await query.orderBy('projects.name', 'asc').execute();
    return rows.map((r) => ({ id: r.id, name: r.name, organizationId: r.organization_id }));
  }

  /** Attach the selected projects (live ones only) and map rows to the public DTO. */
  private async toDtos(rows: TokenRow[]): Promise<AccessTokenDto[]> {
    const selectable = rows.filter((r) => !r.all_projects).map((r) => r.id);
    const byToken = new Map<string, Array<{ id: string; name: string }>>();
    if (selectable.length > 0) {
      // Only projects the owner can reach: same organization for org tokens, an
      // organization the user is currently a member of for personal ones.
      const links = await db
        .selectFrom('access_token_projects')
        .innerJoin('access_tokens', 'access_tokens.id', 'access_token_projects.token_id')
        .innerJoin('projects', 'projects.id', 'access_token_projects.project_id')
        .leftJoin('organization_members', (join) =>
          join
            .onRef('organization_members.organization_id', '=', 'projects.organization_id')
            .onRef('organization_members.user_id', '=', 'access_tokens.user_id'),
        )
        .select(['access_token_projects.token_id', 'projects.id', 'projects.name'])
        .where('access_token_projects.token_id', 'in', selectable)
        .where('projects.deleted_at', 'is', null)
        .where((eb) =>
          eb.or([
            eb.and([
              eb('access_tokens.owner_type', '=', 'organization'),
              eb('access_tokens.organization_id', '=', eb.ref('projects.organization_id')),
            ]),
            eb.and([
              eb('access_tokens.owner_type', '=', 'user'),
              eb('organization_members.user_id', 'is not', null),
            ]),
          ]),
        )
        .orderBy('projects.name', 'asc')
        .execute();
      for (const l of links) {
        const list = byToken.get(l.token_id) ?? [];
        list.push({ id: l.id, name: l.name });
        byToken.set(l.token_id, list);
      }
    }

    // Organization tokens show who created them; personal tokens never do.
    const creatorIds = [...new Set(rows.filter((r) => r.owner_type === 'organization' && r.created_by).map((r) => r.created_by as string))];
    const creators = new Map<string, { id: string; name: string }>();
    if (creatorIds.length > 0) {
      const users = await db.selectFrom('users').select(['id', 'name', 'email']).where('id', 'in', creatorIds).execute();
      for (const u of users) creators.set(u.id, { id: u.id, name: u.name?.trim() ? u.name : u.email });
    }

    return rows.map((r) => ({
      id: r.id,
      name: r.name,
      tokenPrefix: r.token_prefix,
      ownerType: r.owner_type,
      organizationId: r.organization_id,
      createdBy: r.owner_type === 'organization' && r.created_by ? (creators.get(r.created_by) ?? null) : null,
      scopes: r.scopes as AccessTokenScope[],
      writeScopes: r.write_scopes as AccessTokenScope[],
      allProjects: r.all_projects,
      projects: byToken.get(r.id) ?? [],
      expiresAt: r.expires_at ? new Date(r.expires_at).toISOString() : null,
      lastUsedAt: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
      createdAt: new Date(r.created_at).toISOString(),
    }));
  }

  /** Debounced to one write per token per minute, same idea as ApiKeysService. */
  private async touchLastUsed(tokenId: string): Promise<void> {
    const now = Date.now();
    const last = this.lastUsedWrites.get(tokenId);
    if (last !== undefined && now - last < AccessTokensService.LAST_USED_DEBOUNCE_MS) return;

    await db
      .updateTable('access_tokens')
      // tenant-scope-ok: bookkeeping write on a token id that verify() just authenticated
      .set({ last_used_at: new Date() })
      .where('id', '=', tokenId)
      .execute();
    this.lastUsedWrites.set(tokenId, now);
  }
}

export const accessTokensService = new AccessTokensService();
