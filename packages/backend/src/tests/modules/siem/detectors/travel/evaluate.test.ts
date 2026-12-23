import { describe, it, expect } from 'vitest';
import { CITY, IP, World, signIn, time } from './world.js';
import { evaluateTravel, evaluateTravelInTurns, MAX_ALERTS, MAX_PLACES, TRAVEL_LIMITS } from '../../../../../modules/siem/detectors/travel/evaluate.js';
import type { SignIn, TravelAlert } from '../../../../../modules/siem/detectors/travel/types.js';

const days = (alerts: TravelAlert[]) => alerts.map((a) => `${a.day} ${a.pairKey}`);
const run = (signIns: SignIn[], world = new World()) => world.replay('mario', signIns);

function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((x, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((p) => [x, ...p]));
}

describe('speed and distance', () => {
  it('alerts on Milan then Singapore ten minutes later', () => {
    const [alert] = run([signIn('milan', 0, '09:00'), signIn('singapore', 0, '09:10')]);
    expect(alert.pairKey).toBe('it/milan~sg/singapore');
    expect(alert.key).toBe('mario|it/milan~sg/singapore|2026-03-02');
    expect(alert.speedKmh).toBeGreaterThan(50_000);
    expect(alert.distanceKm - alert.effectiveKm).toBeCloseTo(40, 6);
    expect([alert.from.place!.city, alert.to.place!.city]).toEqual(['Milan', 'Singapore']);
  });

  it('allows a real Milan to London flight', () => {
    expect(run([signIn('milan', 0, '07:00'), signIn('london', 0, '10:30')])).toEqual([]);
  });

  it('ignores two nearby cities however close in time', () => {
    expect(run([signIn('milan', 0, '09:00'), signIn('monza', 0, '09:00')])).toEqual([]);
  });

  it('needs both the speed and the distance, after the error radii', () => {
    // 477 km between the centres: under 500 whatever the time.
    expect(run([signIn('milan', 0, '09:00'), signIn('rome', 0, '09:01')])).toEqual([]);
    // Amsterdam is 830 km: with a radius of 400 km what is left is too short.
    const vague = { ...CITY.amsterdam, accuracyKm: 400 };
    expect(run([signIn('milan', 0, '09:00'), signIn('amsterdam', 0, '09:01', { place: vague })])).toEqual([]);
    expect(run([signIn('milan', 0, '09:00'), signIn('amsterdam', 0, '09:01')])).toHaveLength(1);
  });

  it('uses the settings of the detector', () => {
    const flight = [signIn('milan', 0, '07:00'), signIn('london', 0, '10:30')];
    expect(run(flight, new World({ maxSpeedKmh: 200 }))).toHaveLength(1);
    expect(run(flight, new World({ maxSpeedKmh: 200, minDistanceKm: 2000 }))).toEqual([]);
  });

  it('treats two far places at the same instant as impossible', () => {
    const [alert] = run([signIn('milan', 0, '09:00'), signIn('tokyo', 0, '09:00')]);
    expect(alert.speedKmh).toBeNull();
  });

  it('works across the antimeridian', () => {
    const fiji = { countryCode: 'FJ', city: 'Suva', lat: -18.14, lon: 178.44, accuracyKm: 20 };
    const samoa = { countryCode: 'WS', city: 'Apia', lat: -13.83, lon: -171.76, accuracyKm: 20 };
    const pair = [signIn('milan', 0, '09:00', { place: fiji }), signIn('milan', 0, '11:00', { place: samoa, ip: IP.tokyo })];
    expect(run(pair)).toEqual([]); // 1150 km in two hours
  });
});

describe('what does not count', () => {
  const far = (extra: Partial<SignIn>, world = new World()) =>
    run([signIn('milan', 0, '09:00'), signIn('singapore', 0, '09:10', extra)], world);

  it('private addresses and those marked VPN or proxy', () => {
    expect(far({ ip: '10.0.0.5' })).toEqual([]);
    expect(far({ ip: IP.singapore }, new World({ vpnRanges: [IP.singapore] }))).toEqual([]);
    expect(far({ ip: IP.singapore }, new World({ vpnRanges: ['81.2.69.9/32'] }))).toEqual([]);
  });

  it('places without a city, with a huge radius or with broken coordinates', () => {
    expect(far({ place: null })).toEqual([]);
    expect(far({ place: { ...CITY.singapore, city: null } })).toEqual([]);
    expect(far({ place: { ...CITY.singapore, accuracyKm: 1000 } })).toEqual([]);
    expect(far({ place: { ...CITY.singapore, lat: NaN } })).toEqual([]);
  });

  it('still judges a masked address from the saved coordinates', () => {
    expect(far({ ip: null })).toHaveLength(1);
    expect(far({ ip: '[REDACTED_IPV4]' })).toHaveLength(1);
  });

  it('a sender clock ahead of the server, but not a late log', () => {
    expect(far({ recordedAt: time(0, '06:00') })).toEqual([]);
    expect(far({ recordedAt: time(3, '00:00') })).toHaveLength(1);
  });
});

describe('order, repeats and days', () => {
  it('raises one alert per user and pair a day', () => {
    const alerts = run([
      signIn('milan', 0, '09:00'),
      signIn('lagos', 0, '09:05'),
      signIn('milan', 0, '09:10'),
      signIn('lagos', 0, '09:15'),
      signIn('milan', 1, '09:00'),
      signIn('lagos', 1, '09:05'),
      signIn('tokyo', 1, '09:30'),
    ]);
    expect(days(alerts).sort()).toEqual([
      '2026-03-02 it/milan~ng/lagos',
      '2026-03-03 it/milan~jp/tokyo',
      '2026-03-03 it/milan~ng/lagos',
      '2026-03-03 jp/tokyo~ng/lagos',
    ]);
  });

  it('compares a late log with its neighbours in time, not with the last one', () => {
    const world = new World();
    world.replay('mario', [signIn('milan', 0, '09:00'), signIn('milan', 0, '15:00')]);
    const late = signIn('tokyo', 0, '09:30', { recordedAt: time(0, '16:00') });
    expect(world.arrive('mario', late)).toHaveLength(1);
  });

  it('gives the same alerts for every order of arrival', () => {
    const history = [
      signIn('milan', 0, '09:00'),
      signIn('london', 0, '09:30'),
      signIn('milan', 0, '14:00'),
      signIn('newYork', 0, '14:10'),
      signIn('milan', 1, '08:00'),
    ];
    const expected = days(run(history)).sort();
    expect(expected.length).toBeGreaterThan(2);
    for (const order of permutations(history)) expect(days(run(order)).sort()).toEqual(expected);
    expect(days(new World().arrive('mario', ...history)).sort()).toEqual(expected);
  });

  it('never raises less than the full history would, whatever the order', () => {
    const cities = ['milan', 'amsterdam', 'lagos', 'monza'] as const;
    let seed = 11;
    const next = (m: number) => {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      return Math.floor((seed / 2147483648) * m);
    };
    for (let round = 0; round < 300; round++) {
      const history = Array.from({ length: 12 }, () =>
        signIn(cities[next(4)], next(8), `${String(next(24)).padStart(2, '0')}:00`, {
          recordedAt: time(9, '00:00'),
        }),
      );
      const full = days(new World().arrive('mario', ...history));
      expect(days(run(history))).toEqual(expect.arrayContaining(full));
    }
  });

  it('judges only what a new sign-in touches', () => {
    const world = new World();
    world.replay('mario', [signIn('milan', 0, '09:00'), signIn('tokyo', 0, '09:05')]);
    world.alerts.clear();
    expect(world.arrive('mario', signIn('monza', 5, '09:00'))).toEqual([]);
  });

  it('is found by the second of two workers, whichever commits first', () => {
    // Each holds the lock of the user while it stores and judges.
    for (const order of [['milan', 'tokyo'], ['tokyo', 'milan']] as const) {
      const world = new World();
      const first = signIn(order[0], 0, '09:00');
      const second = signIn(order[1], 0, '09:05');
      expect([world.arrive('mario', first).length, world.arrive('mario', second).length]).toEqual([0, 1]);
      expect(world.arrive('mario')).toEqual([]);
    }
  });
});

describe('shared and marked addresses', () => {
  const USERS = ['anna', 'bruno', 'carla', 'dario'];
  // A day at the office, then somewhere else a few minutes later.
  const jump = (city: 'amsterdam' | 'lagos', day: number) => [signIn('milan', day, '09:00'), signIn(city, day, '09:05')];
  /** The office is in use before anything happens. */
  const settled = (world = new World()) => {
    for (const user of USERS) world.replay(user, [signIn('milan', -3, '09:00')]);
    return world;
  };

  it('excuses no address by itself, and proposes the shared ones', () => {
    const world = settled();
    expect(world.last.addressProposals).toEqual([{ ip: IP.milan, users: 4 }]);
    expect(world.replay('anna', jump('lagos', 0))).toHaveLength(1);
  });

  it('gives one notice for a new VPN and keeps every alert', () => {
    const world = settled();
    for (const day of [0, 1, 2]) for (const user of USERS) world.replay(user, jump('amsterdam', day));
    expect([world.alerts.size, world.notices]).toEqual([12, 1]);
    expect(world.incidents.get(IP.amsterdam)).toHaveLength(12);
    expect([...world.alerts.values()].every((a) => a.aboutIp === IP.amsterdam)).toBe(true);
    expect([...world.alerts.values()].filter((a) => !a.underReview)).toHaveLength(1);
  });

  it('alerts on three accounts taken over from one address', () => {
    const world = settled();
    for (const user of ['anna', 'bruno', 'carla']) expect(world.replay(user, jump('lagos', 0))).toHaveLength(1);
    expect(world.incidents.get(IP.lagos)).toHaveLength(3);
  });

  it('is loud again for an attacked user and for an address of a true incident', () => {
    const world = settled();
    world.replay('anna', jump('lagos', 0));
    world.attackAddresses.push(IP.lagos);
    expect(world.replay('bruno', jump('lagos', 1))[0]).toMatchObject({ aboutIp: IP.lagos, underReview: false });
    expect(world.last.addressProposals.map((p) => p.ip)).not.toContain(IP.lagos);

    world.replay('carla', jump('amsterdam', 0));
    world.attacked.add('dario');
    expect(world.replay('dario', jump('amsterdam', 1))[0].underReview).toBe(false);
    expect(world.notices).toBe(4);
  });

  it('hangs the alert on the newer address when the attacker signs in first', () => {
    const world = settled();
    const [alert] = world.replay('anna', [signIn('lagos', 0, '08:55'), signIn('milan', 0, '09:00')]);
    expect(alert.aboutIp).toBe(IP.lagos);
  });

  it('compares an office address and never hangs an alert on it', () => {
    const world = settled(new World({ officeRanges: [IP.milan] }));
    expect(world.last.addressProposals).toEqual([]);
    const [alert] = world.replay('anna', jump('lagos', 0));
    expect(alert.aboutIp).toBe(IP.lagos);
  });

  it('ignores an address marked VPN or proxy', () => {
    const world = settled(new World({ vpnRanges: [IP.amsterdam] }));
    expect(world.replay('anna', jump('amsterdam', 0))).toEqual([]);
  });

  it('has no address to hang a masked alert on, and stays loud', () => {
    const world = new World();
    const masked = jump('lagos', 0).map((s) => ({ ...s, ip: null }));
    expect(world.replay('anna', masked)[0]).toMatchObject({ aboutIp: null, underReview: false });
  });
});

describe('known places', () => {
  // Seen apart, then close together: possible in the morning, not a minute apart.
  const calm = (day: number) => [signIn('milan', day, '08:00'), signIn('amsterdam', day, '12:00')];
  const quick = (day: number) => [signIn('milan', day, '09:00'), signIn('amsterdam', day, '09:01')];
  const PAIR = 'it/milan~nl/amsterdam';
  const until = (day: number) => [{ pairKey: PAIR, expiresAt: time(day, '00:00') }];

  it('proposes a pair seen on three days, and silences nothing by itself', () => {
    const world = new World();
    world.replay('mario', [...calm(0), ...calm(1)]);
    expect(world.last.proposals).toEqual([]);
    world.replay('mario', calm(2));
    expect(world.last.proposals).toEqual([{ pairKey: PAIR, dates: ['2026-03-02', '2026-03-03', '2026-03-04'] }]);
    expect(world.replay('mario', quick(3))).toHaveLength(1);
    expect(world.last.proposals).toEqual([]);
  });

  it('never proposes a pair that has alerted, even once those sign-ins are gone', () => {
    const world = new World();
    world.replay('mario', quick(0));
    world.forget('mario', time(1, '00:00'));
    world.replay('mario', [...calm(40), ...calm(41), ...calm(42)]);
    expect(world.last.proposals).toEqual([]);
  });

  it('is silent for a confirmed pair until the confirmation expires', () => {
    const world = new World();
    world.replay('mario', quick(0));
    world.confirmed.set('mario', until(180));
    expect(world.replay('mario', quick(1))).toEqual([]);
    expect(world.replay('mario', quick(181))).toHaveLength(1);
  });

  it('proposes again a confirmed pair that expired without ever alerting', () => {
    const world = new World();
    world.confirmed.set('mario', until(10));
    world.replay('mario', [...calm(0), ...calm(1), ...calm(2)]);
    expect(world.last.proposals).toEqual([]);
    world.replay('mario', [...calm(20), ...calm(21)]);
    expect(world.last.proposals).toMatchObject([{ pairKey: PAIR }]);
    expect(world.last.proposals[0].dates).toHaveLength(5);
  });

  it('judges nothing for an excluded user, whatever the spelling', () => {
    const world = new World();
    world.excluded.push('root', 'acme\\Administrator');
    expect(world.replay('root', quick(0))).toEqual([]);
    expect(world.replay('ACME\\administrator', quick(0))).toEqual([]);
    expect(world.last.skipped.map((s) => s.reason)).toEqual(['excluded_user', 'excluded_user']);
    expect(world.replay('mario', quick(0))).toHaveLength(1);
  });

  it('keeps an insisting attacker alerting day after day', () => {
    const attack = [0, 1, 2, 3, 4, 5].flatMap((d) => [signIn('milan', d, '09:00'), signIn('lagos', d, '09:30')]);
    const alerts = run(attack);
    expect(new Set(alerts.map((a) => a.day)).size).toBe(6);
  });

  it('keeps alerting on a patient attacker once they come close in time', () => {
    const world = new World();
    const patient = [0, 1, 2].flatMap((d) => [signIn('milan', d, '09:00'), signIn('lagos', d, '19:00')]);
    expect(world.replay('mario', patient)).toEqual([]);
    expect(world.replay('mario', [signIn('milan', 3, '09:00'), signIn('lagos', 3, '09:05')])).toHaveLength(1);
  });

  it('tells users what it cannot see', () => {
    expect(TRAVEL_LIMITS).toMatch(/only at night/);
    expect(TRAVEL_LIMITS).not.toContain('\u2014');
  });
});

describe('volume', () => {
  it('judges a month of 50000 sign-ins quickly', () => {
    const cities = ['milan', 'monza', 'rome', 'london'] as const;
    const signIns = Array.from({ length: 50_000 }, (_, i) =>
      signIn(cities[i % 4], Math.floor(i / 1700), `${String(Math.floor((i % 1700) / 72)).padStart(2, '0')}:00`),
    );
    const started = performance.now();
    new World().arrive('svc', ...signIns);
    expect(performance.now() - started).toBeLessThan(5000);
  });
});

describe('an account seen in very many places', () => {
  /** A different town each second, spread over the globe. */
  const towns = (n: number, from = 0) =>
    Array.from({ length: n }, (_, i) => {
      const k = from + i;
      const at = new Date(time(0, '00:00').getTime() + k * 1000);
      return signIn('milan', 0, '00:00', {
        at,
        recordedAt: at,
        ip: null,
        place: { countryCode: 'XX', city: `town ${k}`, lat: ((k * 37) % 160) - 80, lon: ((k * 101) % 360) - 180, accuracyKm: 5 },
      });
    });
  const input = (signIns: SignIn[]) => ({
    userKey: 'mario',
    signIns,
    fresh: signIns.map((s) => s.id),
    ipUses: [],
    confirmedPairs: [],
    alertedPairs: [],
    excludedUsers: [],
    pendingAddresses: [],
    attackAddresses: [],
    userAttacked: false,
  });

  it('is judged on a limited number of them, and says so', () => {
    const started = performance.now();
    const result = evaluateTravel(input(towns(20_000)));
    expect(performance.now() - started).toBeLessThan(10_000);
    expect(result.crowded).toBe(true);
    expect(result.alerts.length).toBe(MAX_ALERTS);
    expect(result.proposals).toEqual([]);
  }, 30_000);

  it('keeps the places the account is usually in', () => {
    const home = Array.from({ length: 50 }, (_, i) => signIn('milan', 0, '01:00', { id: `home${i}` }));
    const result = evaluateTravel(input([...home, ...towns(MAX_PLACES * 3), signIn('singapore', 0, '01:05')]));
    expect(result.crowded).toBe(true);
    const places = new Set(result.alerts.flatMap((a) => [a.from.place!.city, a.to.place!.city]));
    expect(places).toContain('Milan');
  });

  it('is not said of somebody in few places, however many sign-ins', () => {
    const vpn = ['milan', 'london', 'amsterdam', 'newYork', 'tokyo'] as const;
    const signIns = Array.from({ length: 500 }, (_, i) =>
      signIn(vpn[i % 5], Math.floor(i / 100), `${String(Math.floor((i % 100) / 5)).padStart(2, '0')}:00`),
    );
    expect(evaluateTravel(input(signIns)).crowded).toBe(false);
  });

  it('gives the same answer in turns', async () => {
    const signIns = towns(1_000);
    expect(await evaluateTravelInTurns(input(signIns))).toEqual(evaluateTravel(input(signIns)));
  });
});

describe('a burst of new places in one go', () => {
  const town = (i: number, hours: number) => {
    const at = new Date(time(0, '00:00').getTime() + hours * 3_600_000 + i);
    return signIn('milan', 0, '00:00', {
      id: `t${String(i).padStart(5, '0')}`,
      at,
      recordedAt: at,
      ip: null,
      place: { countryCode: 'NG', city: `town ${i}`, lat: 6 + (i % 50) / 100, lon: 3 + Math.floor(i / 50) / 100, accuracyKm: 5 },
    });
  };

  it('does not push out where the user was before it', () => {
    // Home, seen once, then far more towns near the attacker than are compared.
    const home = signIn('milan', 0, '00:00', { id: 'home' });
    const burst = Array.from({ length: MAX_PLACES * 3 }, (_, i) => town(i, 0.5));
    const result = evaluateTravel({
      userKey: 'mario',
      signIns: [home, ...burst],
      fresh: burst.map((s) => s.id),
      ipUses: [],
      confirmedPairs: [],
      alertedPairs: [],
      excludedUsers: [],
      pendingAddresses: [],
      attackAddresses: [],
      userAttacked: false,
    });
    expect(result.crowded).toBe(true);
    expect(result.alerts.some((a) => a.from.id === 'home')).toBe(true);
  });

  it.each([1, 4])('nor when home comes in the same batch, each town %i times', (times) => {
    const home = signIn('milan', 0, '00:00', { id: 'home' });
    const burst = Array.from({ length: 250 * times }, (_, i) => ({ ...town(i % 250, 0.5), id: `b${String(i).padStart(5, '0')}`, at: town(i, 0.5).at, recordedAt: town(i, 0.5).at }));
    for (const fresh of [burst, [home, ...burst]]) {
      const result = evaluateTravel({
        userKey: 'mario',
        signIns: [home, ...burst],
        fresh: fresh.map((s) => s.id),
        ipUses: [],
        confirmedPairs: [],
        alertedPairs: [],
        excludedUsers: [],
        pendingAddresses: [],
        attackAddresses: [],
        userAttacked: false,
      });
      expect(result.alerts.some((a) => a.from.id === 'home')).toBe(true);
    }
  });
});

describe('places that each come with many coordinates', () => {
  it('stay cheap to compare, usual ones too', () => {
    const signIns = Array.from({ length: 20_000 }, (_, i) => {
      const at = new Date(time(0, '00:00').getTime() + i * 1000);
      return signIn('milan', 0, '00:00', {
        id: `c${String(i).padStart(5, '0')}`,
        at,
        recordedAt: at,
        ip: null,
        place: {
          countryCode: 'XX',
          city: `town ${i % 200}`,
          lat: (((i % 200) * 37) % 160) - 80 + (i % 997) / 2000,
          lon: (((i % 200) * 101) % 360) - 180,
          accuracyKm: 5,
        },
      });
    });
    const started = performance.now();
    const result = evaluateTravel({
      userKey: 'mario',
      signIns,
      fresh: [signIns[signIns.length - 1].id],
      ipUses: [],
      confirmedPairs: [],
      alertedPairs: [],
      excludedUsers: [],
      pendingAddresses: [],
      attackAddresses: [],
      userAttacked: false,
    });
    expect(performance.now() - started).toBeLessThan(8_000);
    expect(result.crowded).toBe(true);
    expect(result.alerts.length).toBeGreaterThan(0);
  }, 30_000);
});
