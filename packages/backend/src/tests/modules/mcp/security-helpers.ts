/** MCP calls as the people and tokens of an organization, for the security and issue tools. */
import type { FastifyInstance } from 'fastify';
import { expect } from 'vitest';
import type { AccessTokenScope } from '@logtide/shared';
import { db } from '../../../database/index.js';
import { accessTokensService } from '../../../modules/access-tokens/service.js';
import { createTestUser } from '../../helpers/factories.js';
import { addOrgMember } from '../incidents/fixtures.js';

export type Headers = Record<string, string>;
interface TokenOptions {
  scope?: AccessTokenScope;
  write?: boolean;
  projectIds?: string[];
}

export function mcpClient(app: () => FastifyInstance) {
  async function rpc(headers: Headers, method: string, params?: unknown) {
    const res = await app().inject({
      method: 'POST',
      url: '/mcp',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      payload: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    expect(res.statusCode).toBe(200);
    return res.json();
  }
  return {
    async call(headers: Headers, name: string, args: Record<string, unknown> = {}) {
      const body = await rpc(headers, 'tools/call', { name, arguments: args });
      if (body.error) return { isError: true, text: String(body.error.message), data: null as any };
      const text: string = body.result.content[0].text;
      const isError = body.result.isError === true;
      return { isError, text, data: (isError ? null : JSON.parse(text)) as any };
    },
    async tools(headers: Headers): Promise<{ name: string; description: string; annotations: Record<string, boolean> }[]> {
      return (await rpc(headers, 'tools/list')).result.tools;
    },
  };
}

async function token(owner: { organizationId: string } | { userId: string }, createdBy: string, opts: TokenOptions) {
  const scope = opts.scope ?? 'security';
  const { token: value } = await accessTokensService.create({
    ownerType: 'organizationId' in owner ? 'organization' : 'user',
    organizationId: 'organizationId' in owner ? owner.organizationId : null,
    userId: 'userId' in owner ? owner.userId : null,
    createdBy,
    name: 't',
    scopes: [scope],
    writeScopes: opts.write === false ? [] : [scope as 'security'],
    allProjects: !opts.projectIds,
    projectIds: opts.projectIds ?? [],
    expiresAt: null,
  });
  return { authorization: `Bearer ${value}` };
}

export const orgToken = (organizationId: string, createdBy: string, opts: TokenOptions = {}) =>
  token({ organizationId }, createdBy, opts);
export const userToken = (userId: string, opts: TokenOptions = {}) => token({ userId }, userId, opts);

export async function personIn(organizationId: string, role: 'admin' | 'member') {
  const user = await createTestUser();
  await addOrgMember(organizationId, user.id, role);
  return user;
}

export const auditOf = (organizationId: string, action: string) =>
  db.selectFrom('audit_log').selectAll().where('organization_id', '=', organizationId).where('action', '=', action as never).execute();
