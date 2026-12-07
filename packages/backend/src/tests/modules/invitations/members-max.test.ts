import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { FastifyInstance } from 'fastify';
import crypto from 'crypto';
import { db } from '../../../database/index.js';
import { invitationsRoutes } from '../../../modules/invitations/routes.js';
import { invitationsService } from '../../../modules/invitations/service.js';
import { organizationsRoutes } from '../../../modules/organizations/routes.js';
import { contextPlugin } from '../../../context/index.js';
import { capabilities } from '../../../capabilities/index.js';
import { isSmtpConfigured } from '../../../config/index.js';
import { createTestContext, createTestSession, createTestUser } from '../../helpers/index.js';

vi.mock('../../../config/index.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../config/index.js')>();
  return { ...original, isSmtpConfigured: vi.fn(() => false) };
});

vi.mock('../../../queue/jobs/invitation-email.js', () => ({
  invitationEmailQueue: { add: vi.fn(() => Promise.resolve()) },
}));

vi.mock('../../../modules/notifications/service.js', () => ({
  notificationsService: {
    createNotification: vi.fn(() => Promise.resolve({ id: 'test-notification-id' })),
  },
}));

type Ctx = Awaited<ReturnType<typeof createTestContext>>;

let app: FastifyInstance;
let ctx: Ctx;
let token: string;

const auth = (t: string) => ({ Authorization: `Bearer ${t}` });
const uniqueEmail = () => `m-${crypto.randomBytes(6).toString('hex')}@example.com`;
const LIMIT_CODE = 'capability.members.max.limit_reached';

async function setEntitlement(orgId: string, limit: number) {
  await db
    .insertInto('organization_entitlements')
    .values({ organization_id: orgId, capability: 'members.max', enabled: null, limit_value: limit })
    .execute();
  capabilities.invalidate(orgId);
}

async function insertInvitation(
  c: Ctx,
  email: string,
  opts: { expired?: boolean; accepted?: boolean } = {}
) {
  const inviteToken = crypto.randomBytes(32).toString('hex');
  await db
    .insertInto('organization_invitations')
    .values({
      organization_id: c.organization.id,
      email: email.toLowerCase(),
      role: 'member',
      token: inviteToken,
      invited_by: c.user.id,
      expires_at: opts.expired
        ? new Date(Date.now() - 1000)
        : new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      accepted_at: opts.accepted ? new Date() : null,
    })
    .execute();
  return inviteToken;
}

function invite(c: Ctx, t: string, email: string) {
  return app.inject({
    method: 'POST',
    url: `/api/v1/invitations/${c.organization.id}/invite`,
    headers: auth(t),
    payload: { email, role: 'member' },
  });
}

function accept(t: string, inviteToken: string) {
  return app.inject({
    method: 'POST',
    url: '/api/v1/invitations/accept',
    headers: auth(t),
    payload: { token: inviteToken },
  });
}

async function memberCount(orgId: string) {
  const rows = await db
    .selectFrom('organization_members')
    .select('id')
    .where('organization_id', '=', orgId)
    .execute();
  return rows.length;
}

beforeAll(async () => {
  app = Fastify();
  await app.register(contextPlugin);
  await app.register(invitationsRoutes, { prefix: '/api/v1/invitations' });
  await app.register(organizationsRoutes, { prefix: '/api/v1/organizations' });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  ctx = await createTestContext();
  token = (await createTestSession(ctx.user.id)).token;
  capabilities.invalidate(ctx.organization.id);
});

describe('members.max enforcement', () => {
  it('blocks an invitation when members plus pending invitations reach the limit', async () => {
    await setEntitlement(ctx.organization.id, 2);
    await insertInvitation(ctx, uniqueEmail());
    const target = await createTestUser({ email: uniqueEmail() });
    const res = await invite(ctx, token, target.email);
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe(LIMIT_CODE);
  });

  it('answers a plain member at the limit with the permission error, not the limit error', async () => {
    const member = await createTestUser({ email: uniqueEmail() });
    await db
      .insertInto('organization_members')
      .values({ organization_id: ctx.organization.id, user_id: member.id, role: 'member' })
      .execute();
    await setEntitlement(ctx.organization.id, 2);
    const memberToken = (await createTestSession(member.id)).token;
    const target = await createTestUser({ email: uniqueEmail() });
    const res = await invite(ctx, memberToken, target.email);
    expect(res.statusCode).toBe(403);
    const body = JSON.parse(res.body);
    expect(body.code).not.toBe(LIMIT_CODE);
    expect(body.error).toContain('Only owners and admins');
  });

  it('gives a non-member the same answer whether or not the organization is at its limit', async () => {
    const outsider = await createTestUser({ email: uniqueEmail() });
    const outsiderToken = (await createTestSession(outsider.id)).token;
    const target = await createTestUser({ email: uniqueEmail() });

    const under = await invite(ctx, outsiderToken, target.email);
    await setEntitlement(ctx.organization.id, 1);
    const atLimit = await invite(ctx, outsiderToken, target.email);

    expect(under.statusCode).toBe(403);
    expect(atLimit.statusCode).toBe(under.statusCode);
    expect(atLimit.body).toBe(under.body);
    expect(JSON.parse(atLimit.body).code).not.toBe(LIMIT_CODE);
  });

  it('allows an invitation under the limit', async () => {
    await setEntitlement(ctx.organization.id, 2);
    const target = await createTestUser({ email: uniqueEmail() });
    const res = await invite(ctx, token, target.email);
    expect(res.statusCode).toBe(201);
  });

  it('does not count an expired invitation', async () => {
    await setEntitlement(ctx.organization.id, 2);
    await insertInvitation(ctx, uniqueEmail(), { expired: true });
    expect(await invitationsService.countSeats(ctx.organization.id)).toBe(1);
    const target = await createTestUser({ email: uniqueEmail() });
    const res = await invite(ctx, token, target.email);
    expect(res.statusCode).toBe(201);
  });

  it('does not count an accepted invitation twice', async () => {
    await insertInvitation(ctx, uniqueEmail(), { accepted: true });
    expect(await invitationsService.countSeats(ctx.organization.id)).toBe(1);
    expect(await invitationsService.countMembers(ctx.organization.id)).toBe(1);
  });

  it('inviting an address that already has a pending invitation does not consume a second seat', async () => {
    await setEntitlement(ctx.organization.id, 2);
    const target = await createTestUser({ email: uniqueEmail() });
    const first = await invite(ctx, token, target.email);
    expect(first.statusCode).toBe(201);
    expect(await invitationsService.countSeats(ctx.organization.id)).toBe(2);

    const repeat = await invite(ctx, token, target.email);
    expect(repeat.statusCode).toBe(409);
    expect(JSON.parse(repeat.body).code).not.toBe(LIMIT_CODE);
    expect(await invitationsService.countSeats(ctx.organization.id)).toBe(2);
  });

  it('blocks accepting when the limit dropped below the member count', async () => {
    await setEntitlement(ctx.organization.id, 3);
    const invitee = await createTestUser({ email: uniqueEmail() });
    const inviteToken = await insertInvitation(ctx, invitee.email);
    await db
      .updateTable('organization_entitlements')
      .set({ limit_value: 1 })
      .where('organization_id', '=', ctx.organization.id)
      .where('capability', '=', 'members.max')
      .execute();
    capabilities.invalidate(ctx.organization.id);

    const inviteeToken = (await createTestSession(invitee.id)).token;
    const res = await accept(inviteeToken, inviteToken);
    expect(res.statusCode).toBe(403);
    expect(JSON.parse(res.body).code).toBe(LIMIT_CODE);
    expect(await memberCount(ctx.organization.id)).toBe(1);
  });

  it('accepts an invitation that holds the last seat', async () => {
    await setEntitlement(ctx.organization.id, 2);
    const invitee = await createTestUser({ email: uniqueEmail() });
    const inviteToken = await insertInvitation(ctx, invitee.email);
    const inviteeToken = (await createTestSession(invitee.id)).token;
    const res = await accept(inviteeToken, inviteToken);
    expect(res.statusCode).toBe(200);
    expect(await memberCount(ctx.organization.id)).toBe(2);
  });

  it('still changes a member role when over the limit', async () => {
    const member = await createTestUser({ email: uniqueEmail() });
    const row = await db
      .insertInto('organization_members')
      .values({ organization_id: ctx.organization.id, user_id: member.id, role: 'member' })
      .returning('id')
      .executeTakeFirstOrThrow();
    await setEntitlement(ctx.organization.id, 1);
    const res = await app.inject({
      method: 'PUT',
      url: `/api/v1/organizations/${ctx.organization.id}/members/${row.id}/role`,
      headers: auth(token),
      payload: { role: 'admin' },
    });
    expect(res.statusCode).toBe(200);
  });

  describe('resending', () => {
    async function invitationRow(inviteToken: string) {
      return db
        .selectFrom('organization_invitations')
        .select(['id', 'expires_at'])
        .where('token', '=', inviteToken)
        .executeTakeFirstOrThrow();
    }
    function resend(t: string, id: string) {
      return app.inject({
        method: 'POST',
        url: `/api/v1/invitations/${ctx.organization.id}/${id}/resend`,
        headers: auth(t),
      });
    }

    beforeEach(() => {
      vi.mocked(isSmtpConfigured).mockReturnValue(true);
    });
    afterAll(() => {
      vi.mocked(isSmtpConfigured).mockReturnValue(false);
    });

    it('blocks resending an expired invitation at the limit and leaves it untouched', async () => {
      await setEntitlement(ctx.organization.id, 1);
      const inviteToken = await insertInvitation(ctx, uniqueEmail(), { expired: true });
      const before = await invitationRow(inviteToken);
      const res = await resend(token, before.id);
      expect(res.statusCode).toBe(403);
      expect(JSON.parse(res.body).code).toBe(LIMIT_CODE);
      const after = await invitationRow(inviteToken);
      expect(after.expires_at.getTime()).toBe(before.expires_at.getTime());
    });

    it('resends an expired invitation when a seat is free', async () => {
      await setEntitlement(ctx.organization.id, 2);
      const inviteToken = await insertInvitation(ctx, uniqueEmail(), { expired: true });
      const before = await invitationRow(inviteToken);
      const res = await resend(token, before.id);
      expect(res.statusCode).toBe(200);
      const after = await invitationRow(inviteToken);
      expect(after.expires_at.getTime()).toBeGreaterThan(Date.now());
    });

    it('still resends a pending invitation at the limit', async () => {
      await setEntitlement(ctx.organization.id, 2);
      const inviteToken = await insertInvitation(ctx, uniqueEmail());
      const row = await invitationRow(inviteToken);
      const res = await resend(token, row.id);
      expect(res.statusCode).toBe(200);
    });
  });

  it('is unlimited by default', async () => {
    for (let i = 0; i < 3; i++) await insertInvitation(ctx, uniqueEmail());
    const target = await createTestUser({ email: uniqueEmail() });
    const res = await invite(ctx, token, target.email);
    expect(res.statusCode).toBe(201);
  });

  it('is isolated per organization', async () => {
    await setEntitlement(ctx.organization.id, 1);
    const ctxB = await createTestContext();
    const tokenB = (await createTestSession(ctxB.user.id)).token;
    capabilities.invalidate(ctxB.organization.id);
    const target = await createTestUser({ email: uniqueEmail() });
    const res = await invite(ctxB, tokenB, target.email);
    expect(res.statusCode).toBe(201);
  });
});
