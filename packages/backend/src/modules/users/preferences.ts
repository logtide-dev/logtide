/**
 * How a person wants to see times and colours. Stored on the account so it
 * follows them; NULL means never chosen.
 */

import { isValidTimeZone } from '@logtide/shared';
import { z } from 'zod';
import { db } from '../../database/index.js';

export const preferencesPatchSchema = z
  .object({
    timeZone: z
      .string()
      .refine((zone) => zone === 'browser' || isValidTimeZone(zone), 'Unknown time zone')
      .optional(),
    hour12: z.boolean().optional(),
    theme: z.enum(['light', 'dark', 'system']).optional(),
  })
  .strict()
  .refine((body) => Object.keys(body).length > 0, 'Nothing to change');

export type PreferencesPatch = z.infer<typeof preferencesPatchSchema>;

export interface AccountPreferences {
  timeZone: string | null;
  hour12: boolean | null;
  theme: 'light' | 'dark' | 'system' | null;
}

export async function getPreferences(userId: string): Promise<AccountPreferences> {
  const row = await db
    .selectFrom('users')
    .select(['time_zone', 'hour12', 'theme'])
    .where('id', '=', userId)
    .executeTakeFirstOrThrow();
  return { timeZone: row.time_zone, hour12: row.hour12, theme: row.theme };
}

export async function updatePreferences(userId: string, patch: PreferencesPatch): Promise<AccountPreferences> {
  await db
    .updateTable('users')
    .set({
      ...(patch.timeZone !== undefined ? { time_zone: patch.timeZone } : {}),
      ...(patch.hour12 !== undefined ? { hour12: patch.hour12 } : {}),
      ...(patch.theme !== undefined ? { theme: patch.theme } : {}),
    })
    .where('id', '=', userId)
    .execute();
  return getPreferences(userId);
}
