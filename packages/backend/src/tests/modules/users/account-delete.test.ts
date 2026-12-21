import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { sql } from 'kysely';
import type { Reservoir } from '@logtide/reservoir';
import { db } from '../../../database/index.js';
import { usersRoutes } from '../../../modules/users/routes.js';
import { usersService, RecentSignInRequiredError } from '../../../modules/users/service.js';
import { OrganizationsService } from '../../../modules/organizations/service.js';
import { purgeOrganization } from '../../../modules/organizations/purge.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import { createTestProject, createTestUser } from '../../helpers/factories.js';
import { incidentsService } from '../../../modules/incidents/service.js';
import { invitationsService } from '../../../modules/invitations/service.js';
import { createTestSession } from '../../helpers/auth.js';
import {
    SOON,
    compressAndMaterialize,
    count,
    engineConfig,
    engineReservoir,
    engineRows,
    eventually,
    expectAllPresent,
    expectAllZero,
    rowsOf,
    seedEngine,
    seedOrganization,
    uid,
    purgeMine,
    withoutBookkeeping,
} from '../../helpers/org-data.js';

const orgService = new OrganizationsService();

/**
 * The account owns `owned` (alone, unless `colleagueInOwned`: then the
 * colleague is a member too) and is a member of `shared`, owned by someone
 * else, where it created a project holding logs, holds a personal access
 * token and left an audit entry.
 */
async function seedAccount(label: string, opts: { telemetry?: boolean; colleagueInOwned?: boolean } = {}) {
    const owned = await seedOrganization(`${label}-owned`, opts);
    const shared = await seedOrganization(`${label}-shared`, opts);
    const user = owned.owner;

    const colleague = await createTestUser({ email: `colleague-${uid()}@example.com` });
    if (opts.colleagueInOwned) {
        await db.insertInto('organization_members').values({ organization_id: owned.org.id, user_id: colleague.id, role: 'admin' }).execute();
    }
    await db.insertInto('organization_members').values({ organization_id: shared.org.id, user_id: user.id, role: 'member' }).execute();

    const created = await createTestProject({ organizationId: shared.org.id, userId: user.id, name: `${label} by user` });
    if (opts.telemetry ?? true) {
        for (let i = 0; i < 3; i++) {
            await db.insertInto('logs').values({ project_id: created.id, service: 'api', level: 'info', message: 'kept', time: new Date() }).execute();
        }
    }
    const personal = await accessTokensService.create({
        ownerType: 'user',
        organizationId: null,
        userId: user.id,
        createdBy: user.id,
        name: 'mine',
        scopes: ['logs'],
        allProjects: false,
        projectIds: [created.id],
        expiresAt: null,
    });
    await sql`
        INSERT INTO audit_log (organization_id, user_id, actor_type, actor_id, user_email, action, category)
        VALUES (${shared.org.id}, ${user.id}, 'user', ${user.id}, ${user.email}, 'project.created', 'config_change')
    `.execute(db);

    return { owned, shared, user, colleague, created, personalToken: personal.token };
}

describe('account delete (TimescaleDB)', () => {
    let app: FastifyInstance;

    beforeAll(async () => {
        app = Fastify();
        await app.register(usersRoutes, { prefix: '/api/v1/auth' });
        await app.ready();
    });

    afterAll(async () => {
        await app.close();
    });

    it('deletes the account with its organizations, keeps what belongs to others, and the purge removes the rest', async () => {
        const a = await seedAccount('acct');
        await compressAndMaterialize();
        expectAllPresent(await rowsOf(a.owned));
        const sharedBefore = await rowsOf(a.shared);

        const s1 = await createTestSession(a.user.id);
        const s2 = await createTestSession(a.user.id);
        expect(await usersService.validateSession(s2.token)).not.toBeNull(); // now cached

        const res = await app.inject({
            method: 'DELETE',
            url: '/api/v1/auth/me',
            headers: { authorization: `Bearer ${s1.token}` },
            payload: { password: a.user.plainPassword },
        });
        expect(res.statusCode).toBe(204);

        // The account and every way in.
        expect(await usersService.getUserById(a.user.id)).toBeNull();
        expect(await usersService.validateSession(s1.token)).toBeNull();
        expect(await usersService.validateSession(s2.token)).toBeNull();
        expect(await accessTokensService.verify(a.personalToken)).toBeNull();
        expect(await count(sql`SELECT count(*)::int AS n FROM organization_members WHERE user_id = ${a.user.id}`)).toBe(0);

        // Its organization (nobody else in it), gone.
        const owned = await db.selectFrom('organizations').select(['deleted_at', 'owner_id']).where('id', '=', a.owned.org.id).executeTakeFirst();
        expect(owned?.deleted_at).not.toBeNull();
        expect(owned?.owner_id).toBeNull();
        expect(await usersService.getUserById(a.colleague.id)).not.toBeNull();

        // The organization of others keeps its project, its logs and its audit trail.
        const created = await db.selectFrom('projects').select(['user_id', 'deleted_at']).where('id', '=', a.created.id).executeTakeFirst();
        expect(created).toEqual({ user_id: null, deleted_at: null });
        expect(await count(sql`SELECT count(*)::int AS n FROM logs WHERE project_id = ${a.created.id}`)).toBe(3);
        expect((await orgService.getUserOrganizations(a.shared.owner.id)).map((o) => o.id)).toContain(a.shared.org.id);
        expect(await count(sql`SELECT count(*)::int AS n FROM audit_log WHERE organization_id = ${a.shared.org.id} AND user_id = ${a.user.id}`)).toBe(1);

        const actions = await db
            .selectFrom('audit_log')
            .select(['action', 'organization_id', 'metadata'])
            .where('resource_id', 'in', [a.user.id, a.owned.org.id])
            .orderBy('time')
            .execute();
        expect(actions.map((r) => r.action)).toEqual(['org.deleted', 'user.deleted']);
        expect(actions[0].metadata).toEqual({ via: 'account_delete' });

        // The address can sign up again.
        await createTestUser({ email: a.user.email });

        const run = await purgeMine(SOON());
        expect(run.failed).toEqual([]);
        expect(run.purged.map((p) => p.organizationId)).toEqual([a.owned.org.id]);
        expectAllZero(await rowsOf(a.owned));
        expect(await rowsOf(a.shared)).toEqual(sharedBefore);
        expect(await count(sql`SELECT count(*)::int AS n FROM logs WHERE project_id = ${a.created.id}`)).toBe(3);
    });

    it('a wrong password changes nothing', async () => {
        const a = await seedAccount('wrong');
        const s = await createTestSession(a.user.id);
        const res = await app.inject({
            method: 'DELETE',
            url: '/api/v1/auth/me',
            headers: { authorization: `Bearer ${s.token}` },
            payload: { password: 'not-the-password' },
        });
        expect(res.statusCode).toBe(400);
        expect(await usersService.getUserById(a.user.id)).not.toBeNull();
        expect(await usersService.validateSession(s.token)).not.toBeNull();
        const owned = await db.selectFrom('organizations').select('deleted_at').where('id', '=', a.owned.org.id).executeTakeFirst();
        expect(owned?.deleted_at).toBeNull();
    });

    it('an organization the user deleted earlier, still waiting for the purge, does not block the account delete', async () => {
        const a = await seedAccount('earlier');
        await orgService.removeOrganization(a.owned.org.id);
        await usersService.deleteUser(a.user.id, a.user.plainPassword as string);
        expect(await usersService.getUserById(a.user.id)).toBeNull();

        // Still there for the purge, not taken by a cascade: row (without its
        // owner) and every piece of data.
        const row = await db.selectFrom('organizations').select(['deleted_at', 'owner_id']).where('id', '=', a.owned.org.id).executeTakeFirst();
        expect(row?.deleted_at).not.toBeNull();
        expect(row?.owner_id).toBeNull();
        const waiting = await rowsOf(a.owned);
        expect(waiting.organizations).toBe(1);
        expect(waiting.projects).toBe(2);
        expect(waiting.logs).toBeGreaterThan(0);
        expect(waiting.audit_log).toBeGreaterThan(0);

        const run = await purgeMine(SOON());
        expect(run.failed).toEqual([]);
        expectAllZero(await rowsOf(a.owned));
    });
});

describe('account delete with organizations other people use', () => {
    let app: FastifyInstance;

    beforeAll(async () => {
        app = Fastify();
        await app.register(usersRoutes, { prefix: '/api/v1/auth' });
        await app.ready();
    });

    afterAll(async () => {
        await app.close();
    });

    it('lists the owned organizations with their member counts', async () => {
        const a = await seedAccount('listing', { colleagueInOwned: true });
        const s = await createTestSession(a.user.id);
        const res = await app.inject({ method: 'GET', url: '/api/v1/auth/me/account', headers: { authorization: `Bearer ${s.token}` } });
        expect(res.statusCode).toBe(200);
        const body = res.json();
        expect(body.hasPassword).toBe(true);
        expect(body.ownedOrganizations).toEqual([
            { id: a.owned.org.id, name: a.owned.org.name, slug: a.owned.org.slug, memberCount: 2, otherMemberCount: 1 },
        ]);
    });

    it('is refused with 409 while an owned organization has other members, and nothing changes', async () => {
        const a = await seedAccount('blocked', { colleagueInOwned: true });
        const s = await createTestSession(a.user.id);
        const res = await app.inject({
            method: 'DELETE',
            url: '/api/v1/auth/me',
            headers: { authorization: `Bearer ${s.token}` },
            payload: { password: a.user.plainPassword },
        });
        expect(res.statusCode).toBe(409);
        const body = res.json();
        expect(body.code).toBe('OWNED_ORGANIZATIONS_HAVE_MEMBERS');
        expect(body.error).toMatch(/Transfer ownership/);
        expect(body.organizations.map((o: { id: string }) => o.id)).toEqual([a.owned.org.id]);

        expect(await usersService.getUserById(a.user.id)).not.toBeNull();
        expect(await usersService.validateSession(s.token)).not.toBeNull();
        const owned = await db.selectFrom('organizations').select('deleted_at').where('id', '=', a.owned.org.id).executeTakeFirst();
        expect(owned?.deleted_at).toBeNull();
        expect((await orgService.getUserOrganizations(a.colleague.id)).map((o) => o.id)).toContain(a.owned.org.id);
    });

    it('goes through once ownership is transferred, and the organization stays with its new owner', async () => {
        const a = await seedAccount('transferred', { colleagueInOwned: true });
        await orgService.transferOwnership(a.owned.org.id, a.user.id, a.colleague.id);

        await usersService.deleteUser(a.user.id, a.user.plainPassword as string);

        expect(await usersService.getUserById(a.user.id)).toBeNull();
        const owned = await db.selectFrom('organizations').select(['deleted_at', 'owner_id']).where('id', '=', a.owned.org.id).executeTakeFirst();
        expect(owned).toEqual({ deleted_at: null, owner_id: a.colleague.id });
    });

    it('an SSO-only account confirms with its email address instead of a password', async () => {
        const user = await createTestUser({ email: `sso-${uid()}@example.com`, password: null });
        const s = await createTestSession(user.id);
        const headers = { authorization: `Bearer ${s.token}` };

        const account = await app.inject({ method: 'GET', url: '/api/v1/auth/me/account', headers });
        expect(account.json()).toEqual({ hasPassword: false, ownedOrganizations: [] });

        const wrong = await app.inject({ method: 'DELETE', url: '/api/v1/auth/me', headers, payload: { confirmEmail: 'someone@else.com' } });
        expect(wrong.statusCode).toBe(400);
        const none = await app.inject({ method: 'DELETE', url: '/api/v1/auth/me', headers, payload: {} });
        expect(none.statusCode).toBe(400);
        expect(await usersService.getUserById(user.id)).not.toBeNull();

        const ok = await app.inject({ method: 'DELETE', url: '/api/v1/auth/me', headers, payload: { confirmEmail: user.email.toUpperCase() } });
        expect(ok.statusCode).toBe(204);
        expect(await usersService.getUserById(user.id)).toBeNull();
    });

    it('an SSO-only account needs a session signed in within the last 15 minutes', async () => {
        const user = await createTestUser({ email: `sso-old-${uid()}@example.com`, password: null });
        const s = await createTestSession(user.id);
        await db
            .updateTable('sessions')
            .set({ created_at: new Date(Date.now() - 20 * 60 * 1000) })
            .where('token', '=', s.token)
            .execute();
        const headers = { authorization: `Bearer ${s.token}` };

        const stale = await app.inject({ method: 'DELETE', url: '/api/v1/auth/me', headers, payload: { confirmEmail: user.email } });
        expect(stale.statusCode).toBe(403);
        expect(stale.json()).toEqual({ error: 'Sign in again to delete your account', code: 'RECENT_SIGN_IN_REQUIRED' });
        expect(await usersService.getUserById(user.id)).not.toBeNull();
        expect(await usersService.validateSession(s.token)).not.toBeNull();

        // a fresh sign-in goes through
        const fresh = await createTestSession(user.id);
        const ok = await app.inject({
            method: 'DELETE',
            url: '/api/v1/auth/me',
            headers: { authorization: `Bearer ${fresh.token}` },
            payload: { confirmEmail: user.email },
        });
        expect(ok.statusCode).toBe(204);
        expect(await usersService.getUserById(user.id)).toBeNull();
    });

    it('an SSO-only account cannot be deleted without the session it signed in with', async () => {
        const user = await createTestUser({ email: `sso-nosess-${uid()}@example.com`, password: null });
        await expect(usersService.deleteUser(user.id, { confirmEmail: user.email })).rejects.toBeInstanceOf(RecentSignInRequiredError);
        const other = await createTestUser({ email: `sso-other-${uid()}@example.com`, password: null });
        const otherSession = await createTestSession(other.id);
        await expect(
            usersService.deleteUser(user.id, { confirmEmail: user.email, sessionToken: otherSession.token }),
        ).rejects.toBeInstanceOf(RecentSignInRequiredError);
        expect(await usersService.getUserById(user.id)).not.toBeNull();
    });

    it('an account with a password cannot confirm with its email alone', async () => {
        const a = await seedAccount('email-only');
        const s = await createTestSession(a.user.id);
        const res = await app.inject({
            method: 'DELETE',
            url: '/api/v1/auth/me',
            headers: { authorization: `Bearer ${s.token}` },
            payload: { confirmEmail: a.user.email },
        });
        expect(res.statusCode).toBe(400);
        expect(await usersService.getUserById(a.user.id)).not.toBeNull();
    });
});

describe('account delete keeps what belongs to others (TimescaleDB)', () => {
    it('comments, status changes and invitations in organizations of others stay, without their author', async () => {
        const a = await seedAccount('records');
        const incident = await sql<{ id: string }>`
            INSERT INTO incidents (organization_id, title, severity) VALUES (${a.shared.org.id}, 'breach', 'high') RETURNING id
        `.execute(db);
        const incidentId = incident.rows[0].id;
        await sql`INSERT INTO incident_comments (incident_id, user_id, comment) VALUES (${incidentId}, ${a.user.id}, 'looking')`.execute(db);
        await sql`INSERT INTO incident_history (incident_id, user_id, action) VALUES (${incidentId}, ${a.user.id}, 'status_changed')`.execute(db);
        const token = uid();
        await db
            .insertInto('organization_invitations')
            .values({ organization_id: a.shared.org.id, email: `new-${uid()}@example.com`, token, invited_by: a.user.id, expires_at: SOON(), role: 'member' } as any)
            .execute();

        await usersService.deleteUser(a.user.id, a.user.plainPassword as string);

        const comments = await incidentsService.listComments(incidentId, a.shared.org.id);
        expect(comments?.map((c) => ({ comment: c.comment, userId: c.userId, userName: c.userName ?? null }))).toEqual([
            { comment: 'looking', userId: null, userName: null },
        ]);
        expect(await count(sql`SELECT count(*)::int AS n FROM incident_history WHERE incident_id = ${incidentId} AND user_id IS NULL`)).toBe(1);

        const invitation = await invitationsService.getInvitationByToken(token);
        expect(invitation?.invitation.invitedBy).toBeNull();
        expect(invitation?.inviterName).toBeNull();
        const pending = await invitationsService.getPendingInvitations(a.shared.org.id, a.shared.owner.id);
        // Next to the one the owner sent when the organization was seeded.
        expect(pending).toHaveLength(2);
        expect(pending.filter((p) => p.invitedBy === null).map((p) => p.inviterName)).toEqual([null]);
    });

    it('the self-monitoring organization passes to another administrator', async () => {
        const a = await seedAccount('internal');
        const other = await createTestUser({ email: `admin-${uid()}@example.com` });
        await db.updateTable('users').set({ is_admin: true }).where('id', 'in', [a.user.id, other.id]).execute();
        // As the self-monitoring setup makes it: its slug, an administrator as owner, its project.
        await db.updateTable('organizations').set({ slug: 'logtide-internal' }).where('id', '=', a.owned.org.id).execute();
        await createTestProject({ organizationId: a.owned.org.id, userId: a.user.id, name: 'Internal Monitoring' });

        await usersService.deleteUser(a.user.id, a.user.plainPassword as string);

        const org = await db.selectFrom('organizations').select(['deleted_at', 'owner_id']).where('id', '=', a.owned.org.id).executeTakeFirstOrThrow();
        expect(org).toEqual({ deleted_at: null, owner_id: other.id });
        expect(await orgService.getMemberRole(a.owned.org.id, other.id)).toBe('owner');
        // Its projects, keys and data keep working for the instance's own logs.
        expect(await count(sql`SELECT count(*)::int AS n FROM projects WHERE organization_id = ${a.owned.org.id} AND deleted_at IS NULL`)).toBe(3);
        expect(await count(sql`SELECT count(*)::int AS n FROM api_keys k JOIN projects p ON p.id = k.project_id WHERE p.organization_id = ${a.owned.org.id}`)).toBe(1);
    });

    it('an organization of a user that only took the internal slug is deleted with the account, not handed over', async () => {
        // Possible before 1.9 reserved the slug: a user's own organization named "LogTide Internal".
        const a = await seedAccount('squatter');
        const admin = await createTestUser({ email: `admin-${uid()}@example.com` });
        await db.updateTable('users').set({ is_admin: true }).where('id', '=', admin.id).execute();
        await db.updateTable('organizations').set({ slug: 'logtide-internal' }).where('id', '=', a.owned.org.id).execute();
        await createTestProject({ organizationId: a.owned.org.id, userId: a.user.id, name: 'Internal Monitoring' });

        await usersService.deleteUser(a.user.id, a.user.plainPassword as string);

        const org = await db.selectFrom('organizations').select(['deleted_at', 'owner_id']).where('id', '=', a.owned.org.id).executeTakeFirstOrThrow();
        expect(org.deleted_at).not.toBeNull();
        expect(org.owner_id).toBeNull();
        expect(await orgService.getMemberRole(a.owned.org.id, admin.id)).toBeNull();
    });

    it('nobody can take the internal slug: not by name, not by choosing it', async () => {
        const user = await createTestUser({ email: `slug-${uid()}@example.com` });
        const named = await orgService.createOrganization({ userId: user.id, name: 'LogTide Internal' });
        expect(named.slug).toBe('logtide-internal-1');
        await expect(orgService.updateOrganization(named.id, user.id, { slug: 'logtide-internal' })).rejects.toThrow('reserved');
        const renamed = await orgService.updateOrganization(named.id, user.id, { name: 'LogTide Internal' });
        expect(renamed.slug).not.toBe('logtide-internal');
    });

    it('a writer locking two organizations of the user in the other order does not make the delete fail', async () => {
        const a = await seedAccount('deadlock');
        const second = await seedOrganization('deadlock-second');
        await db.updateTable('organizations').set({ owner_id: a.user.id }).where('id', '=', second.org.id).execute();
        // The user's alone in it, as in the first one (other members would block the delete).
        await db.deleteFrom('organization_members').where('organization_id', '=', second.org.id).execute();
        const [first, last] = [a.owned.org.id, second.org.id].sort();
        const one = await createTestUser({ email: `w1-${uid()}@example.com` });
        const two = await createTestUser({ email: `w2-${uid()}@example.com` });

        let deleting: Promise<void> | undefined;
        await db.transaction().execute(async (trx) => {
            // Holds the organization the delete locks last...
            await trx.insertInto('organization_members').values({ organization_id: last, user_id: one.id, role: 'member' }).execute();
            deleting = usersService.deleteUser(a.user.id, a.user.plainPassword as string);
            await new Promise((r) => setTimeout(r, 500));
            // ...then wants the one the delete already holds: a deadlock, one side is cancelled.
            await trx.insertInto('organization_members').values({ organization_id: first, user_id: two.id, role: 'member' }).execute().catch(() => undefined);
            // Whichever side PostgreSQL cancels, the writer's rows never land:
            // they would be other members, which block the delete.
            throw new Error('rollback');
        }).catch(() => undefined);

        await expect(deleting).resolves.toBeUndefined();
        expect(await usersService.getUserById(a.user.id)).toBeNull();
        expect(await count(sql`SELECT count(*)::int AS n FROM organizations WHERE id IN (${first}, ${last}) AND deleted_at IS NOT NULL`)).toBe(2);
    });
});

for (const engine of ['clickhouse', 'mongodb'] as const) {
    const config = engineConfig(engine);
    describe.skipIf(!config)(`account delete (${engine}, through the reservoir)`, () => {
        let res: Reservoir;

        beforeAll(async () => {
            res = await engineReservoir(engine, config!);
        }, 120_000);

        afterAll(async () => {
            await res?.close();
        });

        it('purges the data of the organizations the account owned, and only theirs', async () => {
            const a = await seedAccount(`${engine}-acct`, { telemetry: false });
            const owned = a.owned.projects.map((p) => p.id);
            const kept = [...a.shared.projects.map((p) => p.id), a.created.id];
            await seedEngine(res, owned, a.owned.org.id);
            await seedEngine(res, kept, a.shared.org.id);
            const before = await eventually(() => engineRows(res, engine, config!, owned), (r) => r.logs === 4 && r.spans === 4 && r.metrics === 4);
            expect({ logs: before.logs, spans: before.spans, metrics: before.metrics }).toEqual({ logs: 4, spans: 4, metrics: 4 });
            const keptBefore = await eventually(() => engineRows(res, engine, config!, kept), (r) => r.logs === 6);

            await usersService.deleteUser(a.user.id, a.user.plainPassword as string);
            expect(await purgeOrganization(a.owned.org.id, { reservoir: res })).not.toBeNull();

            const after = await eventually(() => engineRows(res, engine, config!, owned), (r) => Object.values(r).every((n) => n === 0));
            expect(Object.fromEntries(Object.entries(after).filter(([, n]) => n !== 0))).toEqual({});
            expect(withoutBookkeeping(await engineRows(res, engine, config!, kept))).toEqual(withoutBookkeeping(keptBefore));
            expectAllZero(await rowsOf(a.owned));
        }, 180_000);
    });
}
