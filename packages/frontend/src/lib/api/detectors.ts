/** Detectors: impossible travel and log volume. */
import type { Severity, SigmaRuleTestSummary } from '@logtide/shared';
import { securityRequest } from './security-request';

export type DetectorType = 'impossible_travel' | 'log_volume';
export type DetectorState = 'draft' | 'test' | 'production' | 'off';

export interface SignInSource {
  name?: string;
  query: string;
  userFields: string[];
  ipFields: string[];
  geoField?: string;
}

export interface TravelConfig {
  signIns: SignInSource[];
  maxSpeedKmh: number;
  minDistanceKm: number;
  excludedUsers: string[];
  vpnRanges: string[];
  officeRanges: string[];
}

export interface WatchedService {
  projectId: string;
  service: string;
}

export type Sensitivity = 'low' | 'medium' | 'high';

export interface VolumeConfig {
  services: WatchedService[];
  timezone: string;
  sensitivity: Sensitivity;
}

export interface Detector {
  id: string;
  type: DetectorType;
  name: string;
  projectId: string | null;
  state: DetectorState;
  severity: Severity;
  config: Record<string, unknown>;
  opensIncident: boolean;
  channelIds: string[];
  emailRecipients: string[];
  lastFiredAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TravelSummary {
  proposedAddresses: number;
  proposedPlaces: number;
}

export interface VolumeSummary {
  services: number;
  watching: number;
  learning: number;
  anomalous: number;
  held: 'ingestion' | 'together' | null;
}

export type DetectorListItem = Detector & { summary: Record<string, unknown> | null };

export interface DetectorInput {
  name: string;
  projectId: string | null;
  severity: Severity;
  opensIncident: boolean;
  channelIds: string[];
  config: TravelConfig | VolumeConfig;
}

export interface SignInDefinition {
  id: string;
  name: string;
  description: string;
  source: SignInSource;
  pipeline: Array<Record<string, unknown>>;
}

export interface TravelPreview {
  logs: number;
  signIns: number;
  users: number;
  alerts: Array<{
    userKey: string;
    day: string;
    from: { place: string; ip: string | null; time: string };
    to: { place: string; ip: string | null; time: string };
    distanceKm: number;
    speedKmh: number | null;
  }>;
  truncated: boolean;
  unreadable: { noUser: number; noPlace: number };
}

export interface ListedService extends WatchedService {
  projectName: string;
}

export interface ServicePreview extends WatchedService {
  historyDays: number;
  enough: boolean;
  alerts: number;
  episodes: Array<{ kind: 'high' | 'errors' | 'silent'; at: string }>;
  recommended: boolean;
  reason: 'steady' | 'too_irregular' | 'not_enough_history';
  silence: 'told' | 'partly' | 'not_told';
}

export interface VolumeStatus {
  services: Array<
    WatchedService & {
      projectName: string | null;
      status: 'starting' | 'learning' | 'watching' | 'anomalous' | 'project_removed';
      readyAt: string | null;
      silence: 'told' | 'not_told';
      open: Array<{ kind: 'high' | 'errors' | 'silent'; since: string; lastAt: string }>;
      delayMinutes: number;
    }
  >;
  hold: { reason: 'ingestion' | 'together'; since: string; services: string[] } | null;
  unreadableSince: string | null;
  /** When the detector was last judged; null before the first time. */
  lastPassAt: string | null;
  /** Last sign that logs could be received: time without one is not judged. */
  lastReceivingAt: string | null;
  retention: { days: number; shorterThanHistory: boolean };
}

export interface KnownPlace {
  id: string;
  userKey: string;
  places: [string, string];
  status: 'proposed' | 'confirmed';
  seenDays: string[];
  confirmedBy: string | null;
  confirmedAt: string | null;
  expiresAt: string | null;
}

export type AddressDecision = 'office' | 'vpn' | 'attack';

export interface DetectorAddress {
  id: string;
  ip: string;
  status: 'pending' | AddressDecision;
  users: number;
  incidentId: string | null;
  proposedAt: string;
  decidedBy: string | null;
  decidedAt: string | null;
}

const at = (id: string, rest = '') => `detectors/${id}${rest}`;

export const detectorsAPI = {
  async list(organizationId: string): Promise<DetectorListItem[]> {
    return (await securityRequest<{ detectors: DetectorListItem[] }>('GET', 'detectors', { query: { organizationId } }))
      .detectors;
  },
  async get(organizationId: string, id: string): Promise<Detector> {
    return (await securityRequest<{ detector: Detector }>('GET', at(id), { query: { organizationId } })).detector;
  },
  async create(
    organizationId: string,
    type: DetectorType,
    input: DetectorInput,
    state: 'draft' | 'test',
  ): Promise<Detector> {
    const body = { organizationId, type, state, ...input };
    return (await securityRequest<{ detector: Detector }>('POST', 'detectors', { body })).detector;
  },
  async update(
    organizationId: string,
    id: string,
    patch: Partial<DetectorInput> & { state?: DetectorState },
  ): Promise<Detector> {
    const body = { organizationId, ...patch };
    return (await securityRequest<{ detector: Detector }>('PATCH', at(id), { body })).detector;
  },
  async testSummary(organizationId: string, id: string): Promise<SigmaRuleTestSummary> {
    return (await securityRequest<{ summary: SigmaRuleTestSummary }>('GET', at(id, '/test-summary'), { query: { organizationId } }))
      .summary;
  },
  remove(organizationId: string, id: string): Promise<void> {
    return securityRequest('DELETE', at(id), { query: { organizationId } });
  },
  preview<T extends TravelPreview | { services: ServicePreview[]; remaining: number }>(
    organizationId: string,
    type: DetectorType,
    projectId: string | null,
    config: TravelConfig | VolumeConfig,
  ): Promise<T> {
    return securityRequest<T>('POST', 'detectors/preview', { body: { organizationId, type, projectId, config } });
  },

  // Impossible travel
  definitions(organizationId: string): Promise<{ definitions: SignInDefinition[]; limits: string }> {
    return securityRequest('GET', 'detectors/definitions', { query: { organizationId } });
  },
  async knownPlaces(organizationId: string, id: string): Promise<KnownPlace[]> {
    return (await securityRequest<{ places: KnownPlace[] }>('GET', at(id, '/known-places'), { query: { organizationId } }))
      .places;
  },
  confirmPlace(organizationId: string, id: string, userKey: string, places: [string, string]): Promise<unknown> {
    return securityRequest('POST', at(id, '/known-places'), { body: { organizationId, userKey, places } });
  },
  removePlace(organizationId: string, id: string, placeId: string): Promise<void> {
    return securityRequest('DELETE', at(id, `/known-places/${placeId}`), { query: { organizationId } });
  },
  async addresses(organizationId: string, id: string): Promise<DetectorAddress[]> {
    return (await securityRequest<{ addresses: DetectorAddress[] }>('GET', at(id, '/addresses'), { query: { organizationId } }))
      .addresses;
  },
  decideAddress(organizationId: string, id: string, ip: string, status: AddressDecision): Promise<void> {
    return securityRequest('PUT', at(id, '/addresses'), { body: { organizationId, ip, status } });
  },
  removeAddress(organizationId: string, id: string, addressId: string): Promise<void> {
    return securityRequest('DELETE', at(id, `/addresses/${addressId}`), { query: { organizationId } });
  },
  eraseUser(organizationId: string, id: string, userKey: string): Promise<{ signIns: number; places: number }> {
    return securityRequest('POST', at(id, '/erase-user'), { body: { organizationId, userKey } });
  },

  // Log volume
  services(organizationId: string, projectId?: string): Promise<{ services: ListedService[]; previewBatch: number }> {
    return securityRequest('GET', 'detectors/log-volume/services', { query: { organizationId, projectId } });
  },
  volumeStatus(organizationId: string, id: string): Promise<VolumeStatus> {
    return securityRequest('GET', at(id, '/services'), { query: { organizationId } });
  },
};
