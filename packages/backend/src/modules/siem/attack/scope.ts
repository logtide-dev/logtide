/**
 * What an organization counts in its coverage: the platforms it does not have,
 * and whether the pre-attack tactics are in. NULL stored = the defaults.
 */

import { ATTACK_PLATFORMS, type AttackScope } from '@logtide/shared';
import { db } from '../../../database/connection.js';
import { PRE_ATTACK_TACTICS } from './coverage.js';

interface StoredScope {
  excludedPlatforms?: unknown;
  includedTactics?: unknown;
}

export async function getAttackScope(organizationId: string): Promise<AttackScope> {
  const row = await db
    .selectFrom('organizations')
    .select('attack_scope')
    .where('id', '=', organizationId)
    .executeTakeFirst();
  const stored = (row?.attack_scope ?? {}) as StoredScope;
  const list = (value: unknown) => (Array.isArray(value) ? value.filter((v) => typeof v === 'string') : []);
  return {
    // A platform ATT&CK no longer names is forgotten.
    excludedPlatforms: list(stored.excludedPlatforms).filter((p) => ATTACK_PLATFORMS.includes(p)),
    includePreAttack: list(stored.includedTactics).length > 0,
  };
}

export async function setAttackScope(organizationId: string, scope: AttackScope): Promise<void> {
  await db
    .updateTable('organizations')
    .set({
      attack_scope: JSON.stringify({
        excludedPlatforms: [...new Set(scope.excludedPlatforms)],
        includedTactics: scope.includePreAttack ? PRE_ATTACK_TACTICS : [],
      }),
    })
    .where('id', '=', organizationId)
    .execute();
}

/** The platforms to count, undefined for all of them. */
export function platformsInScope(scope: AttackScope): string[] | undefined {
  if (scope.excludedPlatforms.length === 0) return undefined;
  return ATTACK_PLATFORMS.filter((p) => !scope.excludedPlatforms.includes(p));
}
