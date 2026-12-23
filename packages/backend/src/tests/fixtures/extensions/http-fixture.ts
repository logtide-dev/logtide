import type { LogtideExtension } from '../../../extensions/types.js';

/**
 * HTTP surface fixture: a session route, an org-role route, an instance admin route, a public route
 * with a raw-buffer JSON parser (webhook style) and a public config entry.
 */
const httpFixture: LogtideExtension = {
  name: 'fixture',
  apiVersion: 1,
  register(api) {
    api.publicConfig(() => ({ enabled: true }));

    api.routes(async (app) => {
      app.get('/me', { preHandler: api.auth.requireSession }, async (request) => ({
        userId: request.user?.id,
      }));

      app.get<{ Params: { orgId: string } }>(
        '/orgs/:orgId/role',
        { preHandler: api.auth.requireOrgRole(['owner', 'admin']) },
        async (request) => ({ role: request.extOrg?.role, orgId: request.extOrg?.id })
      );

      app.get('/admin-only', { preHandler: api.auth.requireInstanceAdmin }, async (request) => ({
        userId: request.extAdmin?.userId,
        email: request.extAdmin?.email,
      }));

      // Registered as a billing webhook is: a scope of its own, with its own parser.
      await app.register(async (webhooks) => {
        webhooks.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_request, body, done) => {
          done(null, body);
        });

        webhooks.post('/hook', async (request) => ({
          isBuffer: Buffer.isBuffer(request.body),
          raw: Buffer.isBuffer(request.body) ? request.body.toString('utf8') : null,
        }));
      });

      // No parser of its own here.
      app.post('/echo', async (request) => ({ isBuffer: Buffer.isBuffer(request.body), body: request.body }));
    });
  },
};

export default httpFixture;
