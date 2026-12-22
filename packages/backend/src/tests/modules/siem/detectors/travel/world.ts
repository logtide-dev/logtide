// A stand-in for the caller: stores sign-ins and alerts the way the service has to.
import { evaluateTravel } from '../../../../../modules/siem/detectors/travel/evaluate.js';
import { userKey } from '../../../../../modules/siem/detectors/travel/places.js';
import type {
  ConfirmedPair,
  GeoPlace,
  IpUse,
  SignIn,
  TravelAlert,
  TravelResult,
  TravelSettings,
} from '../../../../../modules/siem/detectors/travel/types.js';

const place = (countryCode: string, city: string, lat: number, lon: number, accuracyKm = 20): GeoPlace => ({
  countryCode,
  city,
  lat,
  lon,
  accuracyKm,
});

export const CITY = {
  milan: place('IT', 'Milan', 45.46, 9.19),
  monza: place('IT', 'Monza', 45.58, 9.27),
  rome: place('IT', 'Rome', 41.9, 12.5, 100),
  palermo: place('IT', 'Palermo', 38.12, 13.36, 50),
  london: place('GB', 'London', 51.51, -0.13),
  frankfurt: place('DE', 'Frankfurt', 50.11, 8.68),
  amsterdam: place('NL', 'Amsterdam', 52.37, 4.9),
  lagos: place('NG', 'Lagos', 6.45, 3.39, 50),
  singapore: place('SG', 'Singapore', 1.35, 103.82),
  newYork: place('US', 'New York', 40.71, -74.01),
  tokyo: place('JP', 'Tokyo', 35.68, 139.69),
};
export type CityName = keyof typeof CITY;

export const IP: Record<CityName, string> = {
  milan: '81.2.69.1',
  monza: '81.2.69.2',
  rome: '81.2.69.3',
  palermo: '81.2.69.4',
  london: '81.2.69.5',
  frankfurt: '81.2.69.6',
  amsterdam: '81.2.69.7',
  lagos: '81.2.69.8',
  singapore: '81.2.69.9',
  newYork: '81.2.69.10',
  tokyo: '81.2.69.11',
};

const T0 = Date.parse('2026-03-02T00:00:00Z');
/** `day` 0 is Monday 2 March 2026. */
export const time = (day: number, clock: string) => {
  const [h, m] = clock.split(':').map(Number);
  return new Date(T0 + day * 86_400_000 + h * 3_600_000 + m * 60_000);
};

let seq = 0;
export function signIn(city: CityName, day: number, clock: string, extra: Partial<SignIn> = {}): SignIn {
  const at = time(day, clock);
  return { id: `s${String(seq++).padStart(6, '0')}`, ip: IP[city], at, recordedAt: at, place: CITY[city], ...extra };
}

export class World {
  private signIns = new Map<string, SignIn[]>();
  private uses: IpUse[] = [];
  /** Proposals waiting, as the caller would keep them. */
  readonly pending = new Set<string>();
  /** One incident per address under review: its alerts. */
  readonly incidents = new Map<string, TravelAlert[]>();
  notices = 0;
  readonly attackAddresses: string[] = [];
  readonly attacked = new Set<string>();
  private alertedPairs = new Map<string, Set<string>>();
  readonly confirmed = new Map<string, ConfirmedPair[]>();
  readonly excluded: string[] = [];
  readonly alerts = new Map<string, TravelAlert>();
  /** What the last arrival returned. */
  last!: TravelResult;

  constructor(private settings?: Partial<TravelSettings>) {}

  /** One batch of sign-ins of one user arriving together. Returns the new alerts. */
  arrive(user: string, ...batch: SignIn[]): TravelAlert[] {
    const key = userKey(user);
    const stored = this.signIns.get(key) ?? [];
    stored.push(...batch);
    this.signIns.set(key, stored);
    for (const s of batch) if (s.ip) this.uses.push({ ip: s.ip, userKey: key, at: s.at });
    const alerted = this.alertedPairs.get(key) ?? new Set<string>();
    this.alertedPairs.set(key, alerted);

    this.last = evaluateTravel({
      userKey: key,
      signIns: stored,
      fresh: batch.map((s) => s.id),
      ipUses: this.uses,
      pendingAddresses: [...this.pending],
      attackAddresses: this.attackAddresses,
      userAttacked: this.attacked.has(key),
      confirmedPairs: this.confirmed.get(key) ?? [],
      alertedPairs: [...alerted],
      excludedUsers: this.excluded,
      settings: this.settings,
    });

    for (const { ip } of this.last.addressProposals) this.pending.add(ip);
    const added = this.last.alerts.filter((a) => !this.alerts.has(a.key));
    for (const a of added) {
      this.alerts.set(a.key, a);
      alerted.add(a.pairKey);
      const incident = a.aboutIp ? this.incidents.get(a.aboutIp) : undefined;
      if (a.underReview && incident) {
        incident.push(a);
        continue;
      }
      this.notices++;
      if (a.aboutIp && !incident) this.incidents.set(a.aboutIp, [a]);
      else incident?.push(a);
    }
    return added;
  }

  /** Sign-ins arriving one by one. Returns the alerts they raised. */
  replay(user: string, signIns: SignIn[]): TravelAlert[] {
    return signIns.flatMap((s) => this.arrive(user, s));
  }

  /** Retention: drops the sign-ins older than `before`, not the stored pairs. */
  forget(user: string, before: Date): void {
    const key = userKey(user);
    this.signIns.set(key, (this.signIns.get(key) ?? []).filter((s) => s.at >= before));
  }
}
