import { isValidTimeZone } from '@logtide/shared';
import { z } from 'zod';

/** A `timezone` parameter: an IANA name or UTC. */
export const timeZoneSchema = z.string().refine(isValidTimeZone, 'Unknown time zone');

/**
 * The zone the app sends for its own charts. A name this server does not know
 * is not an error there: the chart is drawn in UTC days and says so.
 */
export const viewerZoneSchema = z.string().max(64);
