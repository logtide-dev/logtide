import { db } from '../../../database/connection.js';

/** The longest the score looks back: the 14 days it reads and the 7 of its trend. */
const RESETS_KEPT_MS = 21 * 24 * 3_600_000;

/** A reset older than that changes nothing, and a user's name is in it. */
export async function cleanRiskData(now = new Date()): Promise<void> {
  // tenant-scope-ok: retention of every organization, by age alone
  await db.deleteFrom('entity_risk_resets').where('reset_at', '<', new Date(now.getTime() - RESETS_KEPT_MS)).execute();
}
