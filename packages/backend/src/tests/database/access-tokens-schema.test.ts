import { describe, it, expect } from 'vitest';
import { db } from '../../database/index.js';
import {
  createTestUser,
  createTestOrganization,
  createTestProject,
} from '../helpers/factories.js';

let counter = 0;
const hash = () => `hash-${Date.now()}-${counter++}`;

async function insertOrgToken(organizationId: string | null, createdBy: string | null = null) {
  return db
    .insertInto('access_tokens')
    .values({
      name: 'org token',
      token_hash: hash(),
      token_prefix: 'lta_abcd',
      owner_type: 'organization',
      organization_id: organizationId,
      user_id: null,
      created_by: createdBy,
      scopes: ['logs'],
    })
    .returningAll()
    .executeTakeFirstOrThrow();
}

describe('access tokens schema', () => {
  it('rejects an organization token without organization_id', async () => {
    await expect(insertOrgToken(null)).rejects.toMatchObject({ code: '23514' });
  });

  it('rejects a user token that also carries organization_id', async () => {
    const user = await createTestUser();
    const org = await createTestOrganization();
    await expect(
      db
        .insertInto('access_tokens')
        .values({
          name: 'bad personal',
          token_hash: hash(),
          token_prefix: 'lta_abcd',
          owner_type: 'user',
          user_id: user.id,
          organization_id: org.id,
          scopes: ['logs'],
        })
        .execute(),
    ).rejects.toMatchObject({ code: '23514' });
  });

  it('rejects an unknown owner_type and a duplicate token_hash', async () => {
    const org = await createTestOrganization();
    await expect(
      db
        .insertInto('access_tokens')
        .values({
          name: 'x', token_hash: hash(), token_prefix: 'lta_abcd',
          owner_type: 'team' as never, organization_id: org.id, scopes: ['logs'],
        })
        .execute(),
    ).rejects.toMatchObject({ code: '23514' });

    const h = hash();
    const values = {
      name: 'dup', token_hash: h, token_prefix: 'lta_abcd',
      owner_type: 'organization' as const, organization_id: org.id, scopes: ['logs'],
    };
    await db.insertInto('access_tokens').values(values).execute();
    await expect(db.insertInto('access_tokens').values(values).execute()).rejects.toMatchObject({
      code: '23505',
    });
  });

  it('keeps an org token with created_by null when its creator is deleted', async () => {
    const org = await createTestOrganization();
    const admin = await createTestUser();
    const token = await insertOrgToken(org.id, admin.id);
    expect(token.created_by).toBe(admin.id);

    await db.deleteFrom('users').where('id', '=', admin.id).execute();

    const after = await db
      .selectFrom('access_tokens')
      .selectAll()
      .where('id', '=', token.id)
      .executeTakeFirstOrThrow();
    expect(after.created_by).toBeNull();
  });

  it('deletes a personal token when its owning user is deleted', async () => {
    const user = await createTestUser();
    const token = await db
      .insertInto('access_tokens')
      .values({
        name: 'personal', token_hash: hash(), token_prefix: 'lta_abcd',
        owner_type: 'user', user_id: user.id, scopes: ['logs', 'alerts'],
      })
      .returning('id')
      .executeTakeFirstOrThrow();

    await db.deleteFrom('users').where('id', '=', user.id).execute();

    const rows = await db.selectFrom('access_tokens').select('id').where('id', '=', token.id).execute();
    expect(rows).toHaveLength(0);
  });

  it('removes the grant row when a project is deleted', async () => {
    const org = await createTestOrganization();
    const project = await createTestProject({ organizationId: org.id });
    const token = await insertOrgToken(org.id);
    await db
      .insertInto('access_token_projects')
      .values({ token_id: token.id, project_id: project.id })
      .execute();

    await db.deleteFrom('projects').where('id', '=', project.id).execute();

    const grants = await db
      .selectFrom('access_token_projects')
      .select('token_id')
      .where('token_id', '=', token.id)
      .execute();
    expect(grants).toHaveLength(0);
    const stillThere = await db.selectFrom('access_tokens').select('id').where('id', '=', token.id).execute();
    expect(stillThere).toHaveLength(1);
  });

  it('defaults write_scopes to an empty array', async () => {
    const org = await createTestOrganization();
    const token = await insertOrgToken(org.id);
    expect(token.write_scopes).toEqual([]);
  });

  it('accepts write_scopes within scopes and rejects ones outside scopes or not writable', async () => {
    const org = await createTestOrganization();
    const base = {
      name: 'w', token_prefix: 'lta_abcd', owner_type: 'organization' as const, organization_id: org.id,
    };
    await expect(
      db.insertInto('access_tokens').values({ ...base, token_hash: hash(), scopes: ['alerts', 'errors'], write_scopes: ['errors'] }).execute(),
    ).resolves.toBeDefined();
    await expect(
      db.insertInto('access_tokens').values({ ...base, token_hash: hash(), scopes: ['alerts'], write_scopes: ['errors'] }).execute(),
    ).rejects.toMatchObject({ code: '23514' });
    await expect(
      db.insertInto('access_tokens').values({ ...base, token_hash: hash(), scopes: ['logs'], write_scopes: ['logs'] }).execute(),
    ).rejects.toMatchObject({ code: '23514' });
  });
});
