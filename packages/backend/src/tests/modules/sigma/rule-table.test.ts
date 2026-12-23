import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { db } from '../../../database/index.js';
import { build } from '../../../server.js';
import { createTestContext, createTestSigmaRule } from '../../helpers/factories.js';
import { createTestSession } from '../../helpers/auth.js';

describe('the rule table: quiet and fired filters, all matching rules, export', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await build({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  async function setup() {
    const ctx = await createTestContext();
    const session = await createTestSession(ctx.user.id);
    const orgId = ctx.organization.id;
    const quiet = await createTestSigmaRule({ organizationId: orgId, title: 'Quiet one' });
    const fired = await createTestSigmaRule({ organizationId: orgId, title: '=HYPERLINK("x")' });
    await db.updateTable('sigma_rules')
      .set({ quiet_until: new Date(Date.now() + 3_600_000) }).where('id', '=', quiet.id).execute();
    await db.updateTable('sigma_rules')
      .set({ last_fired_at: new Date(), sigmahq_path: 'rules/a.yml', sigmahq_commit: 'abc' })
      .where('id', '=', fired.id).execute();
    const get = (path: string, organizationId = orgId) =>
      app.inject({
        method: 'GET',
        url: `/api/v1/sigma/rules${path}${path.includes('?') ? '&' : '?'}organizationId=${organizationId}`,
        headers: { authorization: `Bearer ${session.token}` },
      });
    return { orgId, quiet: quiet.id, fired: fired.id, get };
  }

  it('filters on the quiet period and on whether a rule ever fired', async () => {
    const s = await setup();
    const ids = async (path: string) => (await s.get(path)).json().rules.map((r: { id: string }) => r.id);
    expect(await ids('?quiet=true')).toEqual([s.quiet]);
    expect(await ids('?quiet=false')).toEqual([s.fired]);
    expect(await ids('?fired=false')).toEqual([s.quiet]);
    expect(await ids('/matching?fired=true')).toEqual([s.fired]);
  });

  it('exports what is filtered, with author, source and no formulas', async () => {
    const s = await setup();
    const response = await s.get('/export?fired=true');
    expect(response.headers['content-type']).toContain('text/csv');
    const [header, row, rest] = response.body.split('\r\n');
    expect(header).toContain('author,source_url,licence');
    expect(row).toContain(`"'=HYPERLINK(""x"")"`);
    expect(row).toContain('https://github.com/SigmaHQ/sigma/blob/abc/rules/a.yml');
    expect(row).toContain('Detection Rule License 1.1');
    expect(rest).toBe('');
  });

  it('shows nothing of another organization', async () => {
    const s = await setup();
    const other = await setup();
    expect((await s.get('/matching', other.orgId)).statusCode).toBe(403);
    expect((await s.get('/export', other.orgId)).statusCode).toBe(403);
    expect((await s.get('/matching')).json().rules).toHaveLength(2);
  });
});
