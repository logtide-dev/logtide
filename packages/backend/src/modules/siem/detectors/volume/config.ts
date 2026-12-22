/** What a log volume detector keeps in `detectors.config`. */
import { z } from 'zod';

export const MAX_SERVICES = 500;

/** Whether the runtime knows the zone, and so can tell its local days. */
function isTimeZone(value: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}

export const timeZoneSchema = z.string().trim().min(1).max(64).refine(isTimeZone, { message: 'Unknown time zone' });

export const watchedServiceSchema = z.object({
  projectId: z.string().guid(),
  service: z.string().min(1).max(256),
});

export const volumeConfigSchema = z.object({
  services: z.array(watchedServiceSchema).min(1).max(MAX_SERVICES),
  /** The zone whose hours and days are compared: the creator's, unless chosen. */
  timezone: timeZoneSchema.default('UTC'),
  sensitivity: z.enum(['low', 'medium', 'high']).default('medium'),
});

export type WatchedService = z.infer<typeof watchedServiceSchema>;
export type VolumeConfig = z.infer<typeof volumeConfigSchema>;

export const serviceKey = (s: WatchedService): string => `${s.projectId} ${s.service}`;
