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

export interface TravelInput {
  userKey: string;
  /** Every stored sign-in of this user, the new ones included. */
  signIns: SignIn[];
  /** Ids of the sign-ins that have just arrived. */
  fresh: string[];
  /** Uses of the addresses of these sign-ins by anyone, 7 days around each. */
  ipUses: IpUse[];
  /** Pairs an analyst marked "Known place" for this user. */
  confirmedPairs: string[];
  /** Pairs that ever raised an alert for this user. */
  alertedPairs: string[];
  /** Pairs learned earlier: pair key to the day (YYYY-MM-DD) of the third clean observation. */
  learnedPairs: Record<string, string>;
  settings?: Partial<TravelSettings>;
}

export type SkipReason =
  | 'clock_ahead'
  | 'no_city'
  | 'wide_radius'
  | 'private_ip'
  | 'proxy_ip'
  | 'listed_ip'
  | 'company_exit';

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
  learned: { pairKey: string; since: string }[];
  skipped: { id: string; reason: SkipReason }[];
}
