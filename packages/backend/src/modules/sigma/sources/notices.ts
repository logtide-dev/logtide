/** What the owners and admins of an organization are told about its sources of rules. */

import { db } from '../../../database/connection.js';
import { MAX_ORGANIZATION_BYTES } from '../rule-size.js';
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

export function tellWaiting(source: NoticeSource, runId: string): Promise<void> {
  return tellAdmins(
    source,
    `Rule changes from ${source.name} wait for you`,
    'Nothing has changed yet: review the changes, then accept or dismiss them.',
    { event: 'waiting', runId }
  );
}

export function noRoomMessage(missing: number): string {
  const mb = (Math.ceil((missing / 2 ** 20) * 10) / 10).toFixed(1);
  return `The accepted changes were not applied: with them, all the rules of the organization would take ${mb} MB more than the ${MAX_ORGANIZATION_BYTES / 2 ** 20} MB they can take. Delete some of the largest rules and accept the changes again, or dismiss them.`;
}

export function tellNoRoom(source: NoticeSource, missing: number, runId: string): Promise<void> {
  return tellAdmins(
    source,
    `Rule changes from ${source.name} do not fit`,
    `${noRoomMessage(missing)} Until then its rules stay as they are, and newer versions are still read.`,
    { event: 'no_room', runId, missingBytes: missing }
  );
}

/** The others of the same synchronization have been applied. */
export function tellHeld(source: NoticeSource, titles: string[], runId: string): Promise<void> {
  const one = titles.length === 1;
  return tellAdmins(
    source,
    `${titles.length} ${one ? 'rule waits' : 'rules wait'} for your decision`,
    `${source.name} no longer has ${one ? 'this rule' : 'these rules'}, or has a text for ${one ? 'it' : 'them'} that the engine cannot run or that may be another rule: ${listTitles(titles)}. ${one ? 'It goes' : 'They go'} on as ${one ? 'it is' : 'they are'} until you accept or dismiss the change. Everything else has been updated.`,
    { event: 'waiting', runId }
  );
}
