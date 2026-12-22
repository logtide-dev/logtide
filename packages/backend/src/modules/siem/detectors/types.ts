/** Detectors: what is stored in `detectors.config` and what the API takes and gives. */
import { z } from 'zod';
import { parseLogQuery, type Severity } from '@logtide/shared';
import { parseRange } from '../grouping/address.js';

const MAX_RANGES = 200;
const MAX_EXCLUDED = 200;

const rangeSchema = z
  .string()
  .trim()
  .max(60)
  .refine((v) => parseRange(v) !== null, { message: 'Not an IP address or range' });

const fieldSchema = z.string().trim().min(1).max(100);

/** Where sign-ins are read from: a search, and the fields that say who and from where. */
export const signInSourceSchema = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  query: z
    .string()
    .trim()
    .min(1)
    .max(2000)
    .superRefine((q, ctx) => {
      const parsed = parseLogQuery(q);
      if (!parsed.ok) ctx.addIssue({ code: 'custom', message: parsed.error.message });
    }),
  /** Metadata paths, the first with a value wins. */
  userFields: z.array(fieldSchema).min(1).max(5),
  ipFields: z.array(fieldSchema).min(1).max(5),
  /** Where a geoip pipeline step left the place, used when the address is masked. */
  geoField: fieldSchema.default('geo'),
});

export const travelConfigSchema = z.object({
  signIns: z.array(signInSourceSchema).min(1).max(5),
  maxSpeedKmh: z.number().int().min(100).max(5000).default(900),
  minDistanceKm: z.number().int().min(50).max(5000).default(500),
  /** Shared accounts such as root, never judged and never stored. */
  excludedUsers: z.array(z.string().trim().min(1).max(256)).max(MAX_EXCLUDED).default([]),
  vpnRanges: z.array(rangeSchema).max(MAX_RANGES).default([]),
  officeRanges: z.array(rangeSchema).max(MAX_RANGES).default([]),
});

export type SignInSource = z.infer<typeof signInSourceSchema>;
export type TravelConfig = z.infer<typeof travelConfigSchema>;

export type AddressStatus = 'pending' | 'office' | 'vpn' | 'attack';

export interface DetectorView {
  id: string;
  type: 'impossible_travel' | 'log_volume';
  name: string;
  projectId: string | null;
  state: 'draft' | 'test' | 'production' | 'off';
  severity: Severity;
  config: Record<string, unknown>;
  opensIncident: boolean;
  channelIds: string[];
  lastFiredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface KnownPlaceView {
  id: string;
  userKey: string;
  places: [string, string];
  /** `proposed`: seen on three days or more and never impossible. */
  status: 'proposed' | 'confirmed';
  seenDays: string[];
  confirmedBy: string | null;
  confirmedAt: string | null;
  expiresAt: string | null;
}

export interface AddressView {
  id: string;
  ip: string;
  status: AddressStatus;
  users: number;
  incidentId: string | null;
  proposedAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
}

export interface PreviewAlert {
  userKey: string;
  day: string;
  from: { place: string; ip: string | null; time: string };
  to: { place: string; ip: string | null; time: string };
  distanceKm: number;
  speedKmh: number | null;
}

export interface PreviewResult {
  logs: number;
  signIns: number;
  users: number;
  alerts: PreviewAlert[];
  /** More logs matched than were read: the oldest were judged. */
  truncated: boolean;
  /** Matching logs without a user or a place. */
  unreadable: { noUser: number; noPlace: number };
}
