/**
 * api.orgs.listInactive and api.orgs.listForUser against the REAL app (same builder server.ts uses).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import crypto from 'crypto';
import { db } from '../../database/index.js';
import { reservoirReady } from '../../database/reservoir.js';
import { build } from '../../server.js';
import { initExtensions } from '../../extensions/runtime.js';
import type { ExtensionApi } from '../../extensions/types.js';
import { createTestOrganization, createTestUser } from '../helpers/factories.js';

const uniqueEmail = (tag: string) => `ext-act-${tag}-${crypto.randomUUID()}@example.com`;
const uniqueSlug = (tag: string) => `ext-act-${tag}-${crypto.randomUUID().slice(0, 8)}`;
const DAY = 86_400_000;

describe('api.orgs listInactive and listForUser', () => {
  let app: FastifyInstance;
  let api: ExtensionApi;

  beforeAll(async () => {
    await reservoirReady;
    let captured: ExtensionApi | undefined;
    const extensions = await initExtensions(
      [{ name: 'fixture', apiVersion: 1, register: (a) => void (captured = a) }],
      'server'
    );
    api = captured!;
    app = await build({ logger: false, extensions });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  const makeUser = (tag: string, lastLogin: Date | null = null) =>
    createTestUser({ email: uniqueEmail(tag) }).then(async (u) => {
      if (lastLogin) await db.updateTable('users').set({ last_login: lastLogin }).where('id', '=', u.id).execute();
      return u;
    });

  async function makeOrg(tag: string, opts: { ownerLogin?: Date | null; createdAt?: Date } = {}) {
    const owner = await makeUser(`${tag}-owner`, opts.ownerLogin ?? null);
    const org = await createTestOrganization({ name: `Org ${tag}`, slug: uniqueSlug(tag), ownerId: owner.id });
    if (opts.createdAt) {
      await db.updateTable('organizations').set({ created_at: opts.createdAt }).where('id', '=', org.id).execute();
    }
    return { org, owner };
  }

  describe('listInactive', () => {
    it('lists an org whose members never signed in, with a null last login', async () => {
      const before = new Date(Date.now() + DAY);
      const { org } = await makeOrg('never');
      const rows = await api.orgs.listInactive({ before, limit: 500 });
      const row = rows.find((r) => r.id === org.id);
      expect(row).toEqual({
        id: org.id,
        name: org.name,
        createdAt: new Date(org.created_at as unknown as string),
        lastMemberLoginAt: null,
      });
    });

    it('excludes an org where one member signed in at or after the cutoff', async () => {
      const before = new Date(Date.now() - 10 * DAY);
      const old = new Date(Date.now() - 100 * DAY);
      const { org } = await makeOrg('mixed', { ownerLogin: old, createdAt: old });
      const recent = await makeUser('mixed-recent', new Date(Date.now() - DAY));
      await db
        .insertInto('organization_members')
        .values({ organization_id: org.id, user_id: recent.id, role: 'member' })
        .execute();
      const stale = await makeOrg('stale', { ownerLogin: old, createdAt: old });

      const ids = (await api.orgs.listInactive({ before, limit: 500 })).map((r) => r.id);
      expect(ids).not.toContain(org.id);
      expect(ids).toContain(stale.org.id);
    });

    it('reports the latest member login of an inactive org', async () => {
      const before = new Date(Date.now() - 10 * DAY);
      const older = new Date(Date.now() - 100 * DAY);
      const newer = new Date(Date.now() - 50 * DAY);
      const { org } = await makeOrg('latest', { ownerLogin: older, createdAt: older });
      const other = await makeUser('latest-other', newer);
      await db
        .insertInto('organization_members')
        .values({ organization_id: org.id, user_id: other.id, role: 'member' })
        .execute();
      const row = (await api.orgs.listInactive({ before, limit: 500 })).find((r) => r.id === org.id);
      expect(row?.lastMemberLoginAt?.getTime()).toBe(newer.getTime());
    });

    it('only lists orgs created before the cutoff', async () => {
      const before = new Date(Date.now() - 10 * DAY);
      const { org } = await makeOrg('young');
      expect((await api.orgs.listInactive({ before, limit: 500 })).map((r) => r.id)).not.toContain(org.id);
    });

    it('counts an org without members as inactive', async () => {
      const { org } = await makeOrg('empty');
      await db.deleteFrom('organization_members').where('organization_id', '=', org.id).execute();
      const row = (await api.orgs.listInactive({ before: new Date(Date.now() + DAY), limit: 500 })).find(
        (r) => r.id === org.id
      );
      expect(row).toMatchObject({ id: org.id, lastMemberLoginAt: null });
    });

    it('a member whose last login equals the cutoff exactly keeps the org active', async () => {
      const before = new Date(Date.now() - 10 * DAY);
      const old = new Date(Date.now() - 100 * DAY);
      const { org } = await makeOrg('exact', { ownerLogin: old, createdAt: old });
      const edge = await makeUser('exact-edge', before);
      await db
        .insertInto('organization_members')
        .values({ organization_id: org.id, user_id: edge.id, role: 'member' })
        .execute();
      expect((await api.orgs.listInactive({ before, limit: 500 })).map((r) => r.id)).not.toContain(org.id);
      // One millisecond later the same login is before the cutoff: inactive.
      const later = new Date(before.getTime() + 1);
      expect((await api.orgs.listInactive({ before: later, limit: 500 })).map((r) => r.id)).toContain(org.id);
    });

    it('walks a cursor over active and inactive orgs interleaved by id, scoped to its own orgs', async () => {
      const before = new Date(Date.now() + DAY);
      const old = new Date(Date.now() - 100 * DAY);
      const mine: Array<{ id: string; active: boolean }> = [];
      for (let i = 0; i < 8; i++) {
        // Active: the owner signed in after the cutoff.
        const active = i % 2 === 0;
        const { org } = await makeOrg(`walk${i}`, {
          ownerLogin: active ? new Date(before.getTime() + DAY) : old,
          createdAt: old,
        });
        mine.push({ id: org.id, active });
      }
      const expected = mine.filter((o) => !o.active).map((o) => o.id).sort();
      const inactiveOthers = mine.filter((o) => o.active).map((o) => o.id);

      // Page through the whole result two rows at a time, keep only our own.
      const seen: string[] = [];
      let afterId: string | undefined;
      for (;;) {
        const page = await api.orgs.listInactive({ before, limit: 2, afterId });
        for (const r of page) {
          if (afterId) expect(r.id > afterId).toBe(true);
          seen.push(r.id);
        }
        if (page.length < 2) break;
        afterId = page[page.length - 1].id;
      }
      const ours = new Set(mine.map((o) => o.id));
      expect(seen.filter((id) => ours.has(id))).toEqual(expected);
      for (const id of inactiveOthers) expect(seen).not.toContain(id);
      expect(new Set(seen).size).toBe(seen.length);
    });

    it('defaults to 200 rows and rejects a limit above 500', async () => {
      const before = new Date(Date.now() + DAY);
      expect((await api.orgs.listInactive({ before })).length).toBeLessThanOrEqual(200);
      await expect(api.orgs.listInactive({ before, limit: 501 })).rejects.toBeInstanceOf(RangeError);
      await expect(api.orgs.listInactive({ before, limit: 0 })).rejects.toBeInstanceOf(RangeError);
      expect((await api.orgs.listInactive({ before, limit: 500 })).length).toBeLessThanOrEqual(500);
    });

    it('rejects an invalid date or a malformed cursor', async () => {
      await expect(api.orgs.listInactive({ before: new Date('nope') })).rejects.toBeInstanceOf(TypeError);
      await expect(
        api.orgs.listInactive({ before: new Date(), afterId: 'not-a-uuid' })
      ).rejects.toBeInstanceOf(TypeError);
    });
  });

  describe('listForUser', () => {
    it('lists the orgs of a user with the role, and nobody else', async () => {
      const a = await makeOrg('lfu-a');
      const b = await makeOrg('lfu-b');
      const user = await makeUser('lfu-user');
      await api.orgs.addMember(a.org.id, user.id, 'admin');
      await api.orgs.addMember(b.org.id, user.id, 'member');

      const list = await api.orgs.listForUser(user.id);
      expect(list).toEqual(
        [
          { id: a.org.id, role: 'admin' },
          { id: b.org.id, role: 'member' },
        ].sort((x, y) => (x.id < y.id ? -1 : 1))
      );
      expect(await api.orgs.listForUser(a.owner.id)).toEqual([{ id: a.org.id, role: 'owner' }]);
    });

    it('returns [] for an unknown or malformed user id', async () => {
      expect(await api.orgs.listForUser(crypto.randomUUID())).toEqual([]);
      expect(await api.orgs.listForUser('nope')).toEqual([]);
    });
  });
});
