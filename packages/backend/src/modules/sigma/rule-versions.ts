/**
 * The last definitions of a rule, with who changed it and when. A version is
 * written in the same transaction as the change; the first change of a rule
 * that has none keeps what it found too. Every query carries the organization id.
 */

import { sql, type Kysely, type Transaction } from 'kysely';
import {
  MAX_RULE_VERSIONS,
  type SigmaRuleVersion,
  type SigmaRuleVersionDetail,
  type SigmaRuleVersionOrigin,
} from '@logtide/shared';
import { db } from '../../database/connection.js';
import type { Database } from '../../database/types.js';
import { reconstructYaml } from './yaml.js';

type Executor = Kysely<Database> | Transaction<Database>;
type RuleRow = Parameters<typeof reconstructYaml>[0] & { raw_yaml?: string | null };

export function yamlOf(row: RuleRow): string {
  return row.raw_yaml ?? reconstructYaml(row);
}

export interface VersionInput {
  organizationId: string;
  ruleId: string;
  yaml: string;
  origin: SigmaRuleVersionOrigin;
  userId: string | null;
  sourceCommit?: string | null;
  restoredFrom?: number | null;
  /** The definition before the change; null for a new rule. */
  previous?: { yaml: string; updatedAt: Date | string } | null;
}

/**
 * Nothing is written when the text is the one of the last version. Call it in
 * the transaction that updates the rule: its row lock keeps the numbers apart.
 */
export async function recordVersion(trx: Executor, input: VersionInput): Promise<void> {
  const { organizationId, ruleId } = input;
  const last = await trx
    .selectFrom('sigma_rule_versions')
    .select(['version', 'yaml'])
    .where('organization_id', '=', organizationId)
    .where('sigma_rule_id', '=', ruleId)
    .orderBy('version', 'desc')
    .limit(1)
    .executeTakeFirst();
  const known = last?.yaml ?? input.previous?.yaml;
  if (known === input.yaml) return;

  const base = { organization_id: organizationId, sigma_rule_id: ruleId };
  let version = (last?.version ?? 0) + 1;
  if (!last && input.previous) {
    await trx
      .insertInto('sigma_rule_versions')
      .values({
        ...base,
        version,
        origin: 'before',
        yaml: input.previous.yaml,
        created_by: null,
        created_at: new Date(input.previous.updatedAt),
      })
      .execute();
    version++;
  }
  await trx
    .insertInto('sigma_rule_versions')
    .values({
      ...base,
      version,
      origin: input.origin,
      yaml: input.yaml,
      source_commit: input.sourceCommit ?? null,
      restored_from: input.restoredFrom ?? null,
      created_by: input.userId,
    })
    .execute();
  if (version > MAX_RULE_VERSIONS) {
    await trx
      .deleteFrom('sigma_rule_versions')
      .where('organization_id', '=', organizationId)
      .where('sigma_rule_id', '=', ruleId)
      .where('version', '<=', version - MAX_RULE_VERSIONS)
      .execute();
  }
}

function versionQuery(ruleId: string, organizationId: string) {
  return db
    .selectFrom('sigma_rule_versions as v')
    .leftJoin('users as u', 'u.id', 'v.created_by')
    .select([
      'v.version', 'v.origin', 'v.source_commit', 'v.restored_from', 'v.created_by', 'v.created_at',
      'u.name as author_name',
      sql<number>`max(v.version) OVER ()`.as('newest'),
    ])
    .where('v.organization_id', '=', organizationId)
    .where('v.sigma_rule_id', '=', ruleId);
}

function toVersion(row: Awaited<ReturnType<ReturnType<typeof versionQuery>['execute']>>[number]): SigmaRuleVersion {
  return {
    version: row.version,
    origin: row.origin,
    sourceCommit: row.source_commit,
    restoredFrom: row.restored_from,
    author: row.created_by ? { id: row.created_by, name: row.author_name ?? '' } : null,
    createdAt: new Date(row.created_at).toISOString(),
    current: row.version === Number(row.newest),
  };
}

/** Newest first. Empty for a rule never changed since versions exist. */
export async function listVersions(ruleId: string, organizationId: string): Promise<SigmaRuleVersion[]> {
  return (await versionQuery(ruleId, organizationId).orderBy('v.version', 'desc').execute()).map(toVersion);
}

export async function getVersion(
  ruleId: string,
  organizationId: string,
  version: number
): Promise<SigmaRuleVersionDetail | null> {
  const row = (await versionQuery(ruleId, organizationId).execute()).find((v) => v.version === version);
  if (!row) return null;
  const texts = await db
    .selectFrom('sigma_rule_versions')
    .select(['version', 'yaml'])
    .where('organization_id', '=', organizationId)
    .where('sigma_rule_id', '=', ruleId)
    .where('version', '<=', version)
    .orderBy('version', 'desc')
    .limit(2)
    .execute();
  return { ...toVersion(row), yaml: texts[0].yaml, previousYaml: texts[1]?.yaml ?? null };
}
