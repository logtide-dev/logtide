/** Maxima shared by the request schemas of several modules. */
import { z } from 'zod';

/** Addresses one destination or rule writes to. */
export const MAX_EMAIL_RECIPIENTS = 50;
export const MAX_CHANNEL_IDS = 100;

export const emailRecipientsSchema = z
  .array(z.string().email().max(320))
  .max(MAX_EMAIL_RECIPIENTS, `At most ${MAX_EMAIL_RECIPIENTS} recipients`);

export const channelIdsSchema = z.array(z.string().guid()).max(MAX_CHANNEL_IDS, `At most ${MAX_CHANNEL_IDS} destinations`);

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

/** Bodies of the JSON routes; a route that needs more says so itself. */
export const DEFAULT_BODY_BYTES = 1024 * 1024;
/** Logs and events sent in, apart from the batches and OTLP, which have their own. */
export const INGEST_BODY_BYTES = 10 * 1024 * 1024;
/** A whole dashboard: its panels, or the text of its YAML. */
export const DASHBOARD_BODY_BYTES = 4 * 1024 * 1024;
