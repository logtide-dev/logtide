/**
 * The token of a repository, sealed in the database. The address, the name and
 * everything shown never hold it.
 */

import { encryptionAvailable, openSecret, sealSecret } from '../../../utils/secret-box.js';
import type { SourceRow } from './claims.js';
import type { SourceCredentials } from './git-http.js';

export { encryptionAvailable };

/** User names the known hosts want next to a token. Others take any name, or need the one set by hand. */
const USERNAMES: Record<string, string> = {
  'github.com': 'x-access-token',
  'gitlab.com': 'oauth2',
  'bitbucket.org': 'x-bitbucket-api-token-auth',
};
const OTHER_USERNAME = 'oauth2';

export function defaultUsername(url: string): string {
  return USERNAMES[new URL(url).hostname] ?? OTHER_USERNAME;
}

type SealedIn = Pick<SourceRow, 'id' | 'organization_id' | 'token'>;

const contextOf = (organizationId: string, id: string) => ({ organizationId, rowId: id, field: 'token' });

/** `username` null = the usual one of the host. */
export function sealCredentials(organizationId: string, id: string, input: { username: string | null; token: string }): string {
  return sealSecret(JSON.stringify([input.username, input.token]), contextOf(organizationId, id));
}

/** Null when there is no token, 'unreadable' when the key has changed. */
export function openCredentials(row: SealedIn): { username: string | null; token: string } | 'unreadable' | null {
  if (!row.token) return null;
  const opened = openSecret(row.token, contextOf(row.organization_id, row.id));
  if (!opened.ok) return 'unreadable';
  const [username, token] = JSON.parse(opened.value) as [string | null, string];
  return { username, token };
}

export function credentialsFor(row: SealedIn & { url: string | null }): SourceCredentials | 'unreadable' | null {
  const saved = openCredentials(row);
  if (saved === null || saved === 'unreadable') return saved;
  return { username: saved.username ?? defaultUsername(row.url!), token: saved.token };
}
