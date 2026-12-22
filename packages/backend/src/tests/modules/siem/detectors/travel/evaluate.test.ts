import { describe, it, expect } from 'vitest';
import { CITY, IP, World, signIn, time } from './world.js';
import { TRAVEL_LIMITS } from '../../../../../modules/siem/detectors/travel/evaluate.js';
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

  it('private, listed and proxy addresses', () => {
    expect(far({ ip: '10.0.0.5' })).toEqual([]);
    expect(far({ ip: IP.singapore }, new World({ listedRanges: [IP.singapore] }))).toEqual([]);
    expect(far({ ip: IP.singapore }, new World({ proxyRanges: ['81.2.69.9/32'] }))).toEqual([]);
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

describe('company exits', () => {
  // A day at the office, then through the new exit a minute later.
  const switching = (day: number) => [signIn('milan', day, '09:00'), signIn('amsterdam', day, '09:01')];
  // Through the exit first thing in the morning: nothing to compare it with.
  const only = (day: number) => [signIn('amsterdam', day, '09:00')];

  const USERS = ['anna', 'bruno', 'carla', 'dario'];
  // Each from an address of their own, so that nothing else is shared.
  const own = (user: string, day: number, clock: string) =>
    signIn('milan', day, clock, { ip: `81.2.70.${USERS.indexOf(user) + 1}` });
  /** Days before anything happens: without them every address is new. */
  const settled = () => {
    const world = new World();
    for (const user of USERS) world.replay(user, [own(user, -3, '09:00')]);
    return world;
  };

  it('excuses an address three users share without having alerted on it', () => {
    const world = new World();
    for (const user of ['anna', 'bruno', 'carla']) world.replay(user, only(0));
    world.replay('anna', [signIn('milan', 2, '09:00')]);
    expect(world.replay('anna', [signIn('amsterdam', 2, '09:01')])).toEqual([]);
    expect(world.last.skipped.map((s) => s.reason)).toContain('company_exit');
    expect(world.last.exitProposals).toEqual([]);
  });

  it('alerts on three accounts taken over from one address, and proposes it', () => {
    const world = settled();
    const attack = (user: string) => world.replay(user, [own(user, 0, '09:00'), signIn('lagos', 0, '09:05')]);
    expect(USERS.map((u) => attack(u).length)).toEqual([1, 1, 1, 1]);
    expect(world.last.exitProposals).toEqual([{ ip: IP.lagos, users: 4 }]);
  });

  it('alerts on them when their own sign-ins arrive after the attacker ones', () => {
    const world = new World();
    const users = ['anna', 'bruno', 'carla'];
    for (const user of users) world.replay(user, [signIn('lagos', 0, '09:05')]);
    const own = users.map((user) =>
      world.arrive(user, signIn('milan', 0, '09:00', { recordedAt: time(0, '12:00') })).length,
    );
    expect(own).toEqual([1, 1, 1]);
  });

  it('does not let a first sign-in at night clear the address for a taken over account', () => {
    const world = new World();
    const attack = (user: string) =>
      world.replay(user, [
        signIn('milan', 0, '17:00'),
        signIn('lagos', 0, '23:30'),
        signIn('milan', 1, '09:00'),
        signIn('lagos', 1, '09:05'),
      ]);
    expect(['anna', 'bruno', 'carla'].map((u) => attack(u).length)).toEqual([1, 1, 1]);
  });

  it('proposes a new VPN that alerts, until an analyst lists it', () => {
    const world = settled();
    const counts = USERS.map((u) =>
      world.replay(u, [own(u, 0, '09:00'), signIn('amsterdam', 0, '09:01')]).length,
    );
    expect(counts).toEqual([1, 1, 1, 1]);
    expect(world.last.exitProposals).toEqual([{ ip: IP.amsterdam, users: 4 }]);
    expect(run(switching(1), new World({ listedRanges: [IP.amsterdam] }))).toEqual([]);
  });

  it('does not see a takeover of someone only ever seen at the shared office address', () => {
    const world = new World();
    for (const user of USERS) world.replay(user, [signIn('milan', -3, '09:00')]);
    expect(world.replay('anna', [signIn('milan', 0, '09:00'), signIn('lagos', 0, '09:05')])).toEqual([]);
  });

  it('proposes both sides when the detector has no history yet', () => {
    const world = new World();
    for (const user of USERS) world.replay(user, switching(0));
    expect(world.last.exitProposals.map((p) => p.ip)).toEqual([IP.milan, IP.amsterdam]);
  });

  it('keeps an established exit for the others when a newcomer alerts on it', () => {
    const world = new World();
    for (const user of ['anna', 'bruno', 'carla']) world.replay(user, only(0));
    expect(world.replay('newcomer', switching(1))).toHaveLength(1);
    world.replay('anna', [signIn('milan', 2, '09:00')]);
    expect(world.replay('anna', [signIn('amsterdam', 2, '09:01')])).toEqual([]);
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
    expect(world.last.proposals).toEqual([{ pairKey: PAIR, days: 3, since: '2026-03-02' }]);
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
    expect(world.last.proposals).toMatchObject([{ pairKey: PAIR, days: 5 }]);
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
