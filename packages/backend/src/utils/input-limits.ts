/** Maxima shared by the request schemas of several modules. */
import { z } from 'zod';

/** Addresses one destination or rule writes to. */
export const MAX_EMAIL_RECIPIENTS = 50;
export const MAX_CHANNEL_IDS = 100;

export const emailRecipientsSchema = z
  .array(z.string().email().max(320))
  .max(MAX_EMAIL_RECIPIENTS, `At most ${MAX_EMAIL_RECIPIENTS} recipients`);

export const channelIdsSchema = z.array(z.string().guid()).max(MAX_CHANNEL_IDS, `At most ${MAX_CHANNEL_IDS} channels`);

/** A map with at most `maxKeys` entries, counted before any entry is read. */
export function boundedRecord<T extends z.ZodType>(value: T, maxKeys: number, message: string) {
  return z
    .unknown()
    .superRefine((input, ctx) => {
      if (input && typeof input === 'object' && Object.keys(input).length > maxKeys) {
        ctx.addIssue({ code: 'custom', message });
      }
    })
    .pipe(z.record(z.string().max(256), value));
}
