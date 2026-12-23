import { randomBytes } from 'node:crypto';
import { sql } from 'kysely';
import { db } from '../../../database/index.js';
import { createTestContext } from '../../helpers/factories.js';

export async function sessionFor(userId: string): Promise<string> {
  const token = randomBytes(32).toString('hex');
  await db
    .insertInto('sessions')
    .values({ user_id: userId, token, expires_at: new Date(Date.now() + 3600_000) })
    .execute();
  return token;
}

/** A user added to the organization with a role, and their session. */
export async function addMember(organizationId: string, role: 'admin' | 'member') {
  const user = await db
    .insertInto('users')
    .values({ email: `${role}-${randomBytes(6).toString('hex')}@example.com`, name: role, password_hash: 'x' })
    .returning('id')
    .executeTakeFirstOrThrow();
  await db.insertInto('organization_members').values({ organization_id: organizationId, user_id: user.id, role }).execute();
  return { id: user.id, token: await sessionFor(user.id) };
}

export async function ownerContext() {
  const ctx = await createTestContext();
  return { ...ctx, token: await sessionFor(ctx.user.id) };
}

/** Every row of the tables the integrations write to, as one string. */
export async function databaseDump(): Promise<string> {
  const tables = [
    'issue_integrations',
    'project_issue_destinations',
    'audit_log',
    'notifications',
  ];
  const dumps = await Promise.all(
    tables.map(async (table) => {
      const result = await sql<{ row: string }>`SELECT to_jsonb(t)::text AS row FROM ${sql.table(table)} t`.execute(db);
      return result.rows.map((r) => r.row).join('\n');
    })
  );
  return dumps.join('\n');
}

export function captureConsole(vi: typeof import('vitest').vi, logged: string[]): void {
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
      logged.push(args.map((a) => (a instanceof Error ? `${a.message} ${a.stack}` : JSON.stringify(a))).join(' '));
    });
  }
}
