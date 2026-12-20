import crypto from 'crypto';
import { db } from '../../database/index.js';
import { createTestUser } from './factories.js';
import { createTestSession } from './auth.js';

/**
 * Add a new user to an organization with the given role and return the user
 * with a session token, for owner/admin vs member route checks.
 */
export async function createOrgMemberWithSession(organizationId: string, role: 'member' | 'admin') {
  const user = await createTestUser({ email: `${role}-${crypto.randomUUID()}@example.com` });
  await db
    .insertInto('organization_members')
    .values({ organization_id: organizationId, user_id: user.id, role })
    .execute();
  const session = await createTestSession(user.id);
  return { user, token: session.token, headers: { Authorization: `Bearer ${session.token}` } };
}
