/** What the owners and admins of an organization are told about its sources of rules. */

import { db } from '../../../database/connection.js';
import { SOURCE_ERRORS, type SourceErrorCode } from './errors.js';

const LISTED_TITLES = 10;

export interface NoticeSource {
  organizationId: string;
  /** Null = SigmaHQ. */
  repositoryId: string | null;
  name: string;
}

async function tellAdmins(source: NoticeSource, title: string, message: string, metadata: Record<string, unknown>): Promise<void> {
  const admins = await db
    .selectFrom('organization_members')
    .select('user_id')
    .where('organization_id', '=', source.organizationId)
    .where('role', 'in', ['owner', 'admin'])
    .execute();
  if (admins.length === 0) return;
  await db
    .insertInto('notifications')
    .values(
      admins.map((admin) => ({
        user_id: admin.user_id,
        type: 'system' as const,
        title,
        message,
        organization_id: source.organizationId,
        project_id: null,
        metadata: { kind: 'sigma_source', repositoryId: source.repositoryId, ...metadata },
      }))
    )
    .execute();
}

function listTitles(titles: string[]): string {
  const more = titles.length - LISTED_TITLES;
  return titles.slice(0, LISTED_TITLES).join(', ') + (more > 0 ? ` and ${more} more` : '');
}

export function tellFailure(source: NoticeSource, code: SourceErrorCode): Promise<void> {
  return tellAdmins(
    source,
    `Rules from ${source.name} are not being updated`,
    `${SOURCE_ERRORS[code]} The rules it already gave stay as they are.`,
    { event: 'failed', code }
  );
}

export function tellPaused(source: NoticeSource): Promise<void> {
  return tellAdmins(
    source,
    `${source.name} was paused`,
    `The server stopped twice in a row while it was synchronizing ${source.name}, so it is not synchronized any more. Its rules stay as they are. Resume it once the cause is known, for example too little memory for a large repository.`,
    { event: 'paused' }
  );
}

export function tellStopped(source: NoticeSource, rules: { id: string; title: string }[], runId: string): Promise<void> {
  return tellAdmins(
    source,
    `${rules.length} ${rules.length === 1 ? 'rule was' : 'rules were'} turned off`,
    `${source.name} no longer has ${rules.length === 1 ? 'it' : 'them'}: ${listTitles(rules.map((r) => r.title))}. Nothing was deleted, you can turn ${rules.length === 1 ? 'it' : 'them'} on again.`,
    { event: 'stopped', runId, ruleIds: rules.slice(0, 200).map((r) => r.id) }
  );
}

export function tellKept(source: NoticeSource, rules: { id: string; title: string }[], runId: string): Promise<void> {
  const one = rules.length === 1;
  return tellAdmins(
    source,
    `${rules.length} ${one ? 'rule runs' : 'rules run'} with an older text`,
    `The new text ${source.name} has for ${one ? 'it' : 'them'} cannot be run by the engine, so ${one ? 'it goes' : 'they go'} on detecting with the one ${one ? 'it' : 'they'} had: ${listTitles(rules.map((r) => r.title))}. The synchronization says what is not supported.`,
    { event: 'kept', runId, ruleIds: rules.slice(0, 200).map((r) => r.id) }
  );
}

export function tellWaiting(source: NoticeSource, removed: number, runId: string, becauseOfRemovals: boolean): Promise<void> {
  return tellAdmins(
    source,
    `Rule changes from ${source.name} wait for you`,
    becauseOfRemovals
      ? `The last synchronization would turn off ${removed} ${removed === 1 ? 'rule' : 'rules'} that ${source.name} no longer has, in production or many at once. Nothing has changed yet: check that this is what you want, then accept or dismiss the changes.`
      : `Nothing has changed yet: review the changes, then accept or dismiss them.`,
    { event: 'waiting', runId }
  );
}
