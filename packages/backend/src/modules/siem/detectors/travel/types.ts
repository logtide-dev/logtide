export interface GeoPlace {
  lat: number;
  lon: number;
  /** Error radius in km, null when unknown. */
  accuracyKm: number | null;
  city: string | null;
  countryCode: string;
}

/** A successful sign-in. */
export interface SignIn {
  id: string;
  /** Address, masking label (`[HASH:...]`) or null. */
  ip: string | null;
  /** Time written by the sender. */
  at: Date;
  /** Time the server stored it, from the server clock. */
  recordedAt: Date;
  place: GeoPlace | null;
}

/** An address used by a user, for any user of the organization. */
export interface IpUse {
  ip: string;
  userKey: string;
  at: Date;
}

export interface TravelSettings {
  maxSpeedKmh: number;
  minDistanceKm: number;
  /** Addresses and CIDR ranges listed by the organization. */
  listedRanges: string[];
  /** Addresses and CIDR ranges of proxies. */
  proxyRanges: string[];
}

/** A pair of places an analyst marked "Known place" for one user. */
export interface ConfirmedPair {
  pairKey: string;
  /** Sign-ins after this are judged again. */
  expiresAt: Date;
}

export interface TravelInput {
  userKey: string;
  /** Every stored sign-in of this user, the new ones included. */
  signIns: SignIn[];
  /** Ids of the sign-ins that have just arrived. */
  fresh: string[];
  /** Uses of the addresses of these sign-ins by anyone, 7 days around each. */
  ipUses: IpUse[];
  /** Addresses whose first sign-ins by a user were part of an impossible pair. */
  suspectUses: { ip: string; userKey: string }[];
  confirmedPairs: ConfirmedPair[];
  /** Pairs that ever raised an alert for this user. */
  alertedPairs: string[];
  /** Users the organization does not want judged, such as shared accounts. */
  excludedUsers: string[];
  settings?: Partial<TravelSettings>;
}

export type SkipReason =
  | 'clock_ahead'
  | 'no_city'
  | 'wide_radius'
  | 'private_ip'
  | 'proxy_ip'
  | 'listed_ip'
  | 'company_exit'
  | 'excluded_user';

export interface TravelAlert {
  /** Unique: user, pair and day. */
  key: string;
  userKey: string;
  pairKey: string;
  /** UTC day of the later sign-in. */
  day: string;
  from: SignIn;
  to: SignIn;
  distanceKm: number;
  /** Distance left after both error radii. */
  effectiveKm: number;
  /** Null when the two sign-ins have the same time. */
  speedKmh: number | null;
}

export interface TravelResult {
  alerts: TravelAlert[];
  /** Pairs to offer as "Known place": seen on three days or more, never impossible. */
  proposals: { pairKey: string; days: number; since: string }[];
  /** Addresses to store as suspect for this user. */
  suspectIps: string[];
  /** Addresses three users share that are not treated as a company exit: to offer for listing. */
  exitProposals: { ip: string; users: number }[];
  skipped: { id: string; reason: SkipReason }[];
}
