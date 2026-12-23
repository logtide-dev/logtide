/** The issue of an error through MCP: shown first, sent only when confirmed, once. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { randomBytes, randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';

vi.mock('dns/promises', () => ({ lookup: vi.fn(async () => [{ address: '93.184.216.34', family: 4 }]) }));

import { build } from '../../../server.js';
import { config } from '../../../config/index.js';
import { db } from '../../../database/index.js';
import { errorIssuesService } from '../../../modules/integrations/error-issues.js';
import { streamTicketService } from '../../../modules/streaming/stream-ticket-service.js';
import { integrationsService } from '../../../modules/integrations/service.js';
import { __setSafeFetchImpl } from '../../../utils/ssrf-guard.js';
import { createTestContext, createTestProject } from '../../helpers/factories.js';
import { fakeNetwork, json, type SentRequest } from '../integrations/fake-tracker.js';
import { auditOf, mcpClient, orgToken, personIn, userToken, type Headers } from './security-helpers.js';

const mutable = config as { LOGTIDE_ENCRYPTION_KEY?: string };
const isProbe = (r: SentRequest) => JSON.stringify(r.body) === '{}';

describe('MCP issue tools', () => {
  let app: FastifyInstance;
  let ctx: Awaited<ReturnType<typeof createTestContext>>;
  let member: Headers;
  let memberId: string;
  let groupId: string;
  let sent: SentRequest[];
  let isPrivate: boolean;
  let onCreate: () => Response | Promise<Response>;
  const { call, tools } = mcpClient(() => app);
  const creations = () => sent.filter((r) => r.method === 'POST' && !isProbe(r));

  beforeAll(async () => {
    app = await build({ logger: false });
    await app.ready();
  });
  afterAll(() => app.close());

  beforeEach(async () => {
    for (const level of ['log', 'warn', 'error'] as const) vi.spyOn(console, level).mockImplementation(() => {});
    mutable.LOGTIDE_ENCRYPTION_KEY = randomBytes(32).toString('base64');
    ctx = await createTestContext();
    isPrivate = false;
    onCreate = () => json(201, { number: 7, html_url: 'https://github.com/acme/shop/issues/7' });
    sent = fakeNetwork((r) => {
      if (r.url.endsWith('/user')) return json(200, { login: 'octo' });
      if (r.url.includes('/user/repos')) return json(200, [{ full_name: 'acme/shop', private: isPrivate }]);
      if (r.url.endsWith('/repos/acme/shop')) return json(200, { full_name: 'acme/shop', private: isPrivate });
      if (r.method === 'POST') return isProbe(r) ? json(422, {}) : onCreate();
      if (/\/issues\/\d+$/.test(r.url)) return json(200, { state: 'open', title: 'private title' });
      return json(200, []);
    });
    const { id: integrationId } = await integrationsService.create(ctx.organization.id, ctx.user.id, {
      name: 'GitHub',
      credentials: { provider: 'github', token: 'github_pat_SEGRETOgithub0000000000' },
    });
    await integrationsService.setProjectDestination(ctx.organization.id, ctx.project.id, {
      integrationId,
      destinationId: 'acme/shop',
      labels: ['bug'],
    });
    const fingerprint = randomUUID();
    await db
      .insertInto('exceptions')
      .values({
        organization_id: ctx.organization.id,
        project_id: ctx.project.id,
        log_id: randomUUID(),
        exception_type: 'TypeError',
        exception_message: 'boom for jane@example.com',
        language: 'nodejs',
        fingerprint,
        raw_stack_trace: 'at main',
        frame_count: 0,
      })
      .execute();
    groupId = (await db.selectFrom('error_groups').select('id').where('fingerprint', '=', fingerprint).executeTakeFirstOrThrow()).id;
    memberId = (await personIn(ctx.organization.id, 'member')).id;
    member = await userToken(memberId, { scope: 'errors' });
    sent.length = 0;
  });
  afterEach(() => {
    __setSafeFetchImpl(null);
    vi.restoreAllMocks();
    mutable.LOGTIDE_ENCRYPTION_KEY = undefined;
  });

  const draft = async (over: object = {}) => (await call(member, 'create_error_issue', { groupId, ...over })).data;
  const confirmed = (d: any, over: object = {}) =>
    call(member, 'create_error_issue', { groupId, title: d.draft.title, body: d.draft.body, confirm: d.confirm, ...over });

  it('returns the draft and who reads it, and creates nothing', async () => {
    const d = await draft();
    expect(d).toMatchObject({ created: false, confirm: expect.any(String), draft: { tracker: 'github', destination: 'acme/shop', isPublic: true, labels: ['bug'] } });
    expect(d.draft.whoReadsIt).toMatch(/PUBLIC/);
    expect(d.draft.title).toContain('TypeError');
    expect(JSON.stringify(d)).not.toContain('jane@');
    expect(creations()).toHaveLength(0);
  });

  it('sends what was shown once confirmed, as the person of the token, and only once', async () => {
    const d = await draft();
    const res = await confirmed(d);
    expect(res.data).toMatchObject({ created: true, issue: { state: 'linked', tracker: 'github', key: '#7', issueState: 'open' } });
    expect(creations().map((r) => r.body)).toMatchObject([{ title: d.draft.title, body: d.draft.body }]);
    expect(await auditOf(ctx.organization.id, 'errorgroup.issue_created')).toMatchObject([
      { user_id: memberId, resource_id: groupId, metadata: { via: 'mcp', issue: '#7' } },
    ]);
    const again = await confirmed(d);
    expect(again.text).toMatch(/already has an issue: #7/);
    expect(creations()).toHaveLength(1);
    const seen = await call(member, 'get_error_group', { groupId });
    expect(seen.data.group.issue).toMatchObject({ key: '#7', issueState: 'open' });
    const list = await call(member, 'list_error_groups', { projectId: ctx.project.id });
    expect(list.data.groups[0].issue).toMatchObject({ key: '#7' });
  });

  it('asks again when the text, the visibility or the code is not what was shown', async () => {
    const d = await draft();
    const edited = await confirmed(d, { body: 'other text' });
    expect(edited.data).toMatchObject({ created: false, reason: expect.any(String), draft: { body: 'other text' } });
    expect((await confirmed(d, { confirm: 'yes' })).data.created).toBe(false);
    expect((await call(member, 'create_error_issue', { groupId, confirm: d.confirm })).isError).toBe(true);
    isPrivate = true;
    const moved = await confirmed(d);
    expect(moved.data).toMatchObject({ created: false, draft: { isPublic: false } });
    expect(creations()).toHaveLength(0);
    // The person agreed to the edited text.
    isPrivate = false;
    expect((await confirmed(edited.data)).data.created).toBe(true);
    expect(creations().map((r) => r.body.body)).toEqual(['other text']);
  });

  it('never asks again a tracker that gave no clear answer', async () => {
    onCreate = () => {
      throw new Error('socket hang up');
    };
    const d = await draft();
    const res = await confirmed(d);
    expect(res.data).toMatchObject({ created: null, issue: { state: 'needs_check' } });
    expect(res.text).not.toContain('attempt"');
    onCreate = () => json(201, { number: 8, html_url: 'https://github.com/acme/shop/issues/8' });
    expect((await confirmed(d)).text).toMatch(/not tried again/);
    expect((await call(member, 'create_error_issue', { groupId })).isError).toBe(true);
    expect(creations()).toHaveLength(1);
    // The way out.
    const linked = await call(member, 'link_error_issue', { groupId, url: 'https://github.com/acme/shop/issues/7' });
    expect(linked.data.issue).toMatchObject({ state: 'linked', key: '#7' });
    expect(await auditOf(ctx.organization.id, 'errorgroup.issue_linked')).toMatchObject([
      { user_id: memberId, metadata: { via: 'mcp' } },
    ]);
  });

  it('is refused to organization tokens, read-only tokens, other projects and other organizations', async () => {
    const other = await createTestProject({ organizationId: ctx.organization.id, userId: ctx.user.id });
    const stranger = await createTestContext();
    const url = 'https://github.com/acme/shop/issues/7';
    const readOnly = await userToken(memberId, { scope: 'errors', write: false });
    expect((await tools(readOnly)).map((t) => t.name)).not.toContain('create_error_issue');
    const refused = [
      [await orgToken(ctx.organization.id, ctx.user.id, { scope: 'errors' }), /personal access tokens only/],
      [await userToken(memberId, { scope: 'errors', projectIds: [other.id] }), /not found or not accessible/],
      [await userToken(stranger.user.id, { scope: 'errors' }), /not found or not accessible/],
      [readOnly, /./],
    ] as const;
    for (const [h, why] of refused) {
      for (const [name, args] of [['create_error_issue', { groupId }], ['link_error_issue', { groupId, url }]] as const) {
        const res = await call(h, name, args);
        expect(res.isError).toBe(true);
        expect(res.text).toMatch(why);
      }
    }
    expect(sent).toHaveLength(0);
  });

  it('takes a code once: after the issue was unlinked the text is shown again', async () => {
    const d = await draft();
    await confirmed(d);
    await errorIssuesService.unlink(ctx.organization.id, groupId);
    expect((await confirmed(d)).data).toMatchObject({ created: false, reason: expect.any(String), confirm: expect.any(String) });
    expect(creations()).toHaveLength(1);
  });

  it('takes it from the person it was shown to only, and for a quarter of an hour', async () => {
    const d = await draft();
    const args = { groupId, title: d.draft.title, body: d.draft.body, confirm: d.confirm };
    const other = await userToken((await personIn(ctx.organization.id, 'member')).id, { scope: 'errors' });
    expect((await call(other, 'create_error_issue', args)).data.created).toBe(false);
    await db.updateTable('stream_tickets').set({ expires_at: new Date(Date.now() - 1000) }).where('user_id', '=', memberId).execute();
    expect((await confirmed(d)).data.created).toBe(false);
    expect(creations()).toHaveLength(0);
  });

  it('two requests with one code make one issue, and a code opens no stream', async () => {
    const d = await draft();
    const stored = await db.selectFrom('stream_tickets').select('ticket').where('user_id', '=', memberId).execute();
    for (const code of [d.confirm, ...stored.map((r) => r.ticket)]) expect(await streamTicketService.consumeTicket(code)).toBeNull();
    await Promise.all([confirmed(d), confirmed(d)]);
    expect(creations()).toHaveLength(1);
  });

  it('says so when the project has no destination', async () => {
    await integrationsService.removeProjectDestination(ctx.organization.id, ctx.project.id);
    expect((await call(member, 'create_error_issue', { groupId })).text).toMatch(/no issue destination/);
  });
});
