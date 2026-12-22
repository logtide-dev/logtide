import { isValidTimeZone } from '@logtide/shared';
import { z } from 'zod';

/** A `timezone` parameter: an IANA name or UTC. */
export const timeZoneSchema = z.string().refine(isValidTimeZone, 'Unknown time zone');
