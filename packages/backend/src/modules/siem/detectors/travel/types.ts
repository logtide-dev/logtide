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
  /** Addresses marked "Office": a real place, compared like any other. */
  officeRanges: string[];
  /** Addresses listed or marked "VPN or proxy": their place means nothing. */
  vpnRanges: string[];
}

/** A pair of places an analyst marked "Known place" for one user. */
export interface ConfirmedPair {
  pairKey: string;
  /** Sign-ins after this are judged again. */
  expiresAt: Date;
}

export interface TravelInput {
  userKey: string;
  /** The stored sign-ins of this user around the new ones, those included. */
  signIns: SignIn[];
  /** When this user first used each address, when `signIns` does not reach that far back. */
  firstUses?: { ip: string; at: Date }[];
  /** Place keys the user usually is at, when `signIns` cannot tell. They are never left out. */
  usualPlaces?: string[];
  /** Ids of the sign-ins that have just arrived. */
  fresh: string[];
  /** Uses of the addresses of these sign-ins by anyone, 7 days around each. */
  ipUses: IpUse[];
  /** Addresses with a proposal waiting for an analyst. */
  pendingAddresses: string[];
  /** Addresses that were part of an incident marked true. */
  attackAddresses: string[];
  /** An analyst has confirmed that this user was attacked. */
  userAttacked: boolean;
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
  | 'vpn_ip'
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
  /** The address the alert most likely hangs on, null when neither side has one to mark. */
  aboutIp: string | null;
  /**
   * A proposal for `aboutIp` is waiting: file the detection with the others of
   * that address, which gave their notice once.
   */
  underReview: boolean;
}

export interface TravelResult {
  alerts: TravelAlert[];
  /** Pairs to offer as "Known place": seen on three days or more, never impossible. */
  proposals: { pairKey: string; dates: string[] }[];
  /**
   * Addresses that should have a proposal waiting: those alerts hang on, and
   * those three users share within seven days.
   */
  addressProposals: { ip: string; users: number }[];
  /** More places, or alerts, than one judgment takes: the account looks like a machine. */
  crowded: boolean;
  skipped: { id: string; reason: SkipReason }[];
}
