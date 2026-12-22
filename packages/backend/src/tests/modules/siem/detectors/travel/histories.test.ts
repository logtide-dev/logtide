// Invented but plausible months of sign-ins, one user each: what the analyst would get.
import { describe, it, expect } from 'vitest';
import { CITY, IP, World, signIn, type CityName } from './world.js';
import type { SignIn } from '../../../../../modules/siem/detectors/travel/types.js';

const DAYS = Array.from({ length: 28 }, (_, i) => i).filter((d) => d % 7 < 5);
const at = (s: SignIn[], user = 'mario') => new World().replay(user, s).map((a) => `${a.day} ${a.pairKey}`);

/** An address whose location differs from where the person is. */
const via = (city: CityName, day: number, clock: string, ip: string) => signIn(city, day, clock, { ip });

describe('a month of sign-ins', () => {
  it('office and a phone on a carrier that exits in Rome: quiet', () => {
    const history = DAYS.flatMap((d) => [
      signIn('milan', d, '08:45'),
      via('rome', d, '12:30', '151.38.0.10'),
      signIn('milan', d, '14:00'),
    ]);
    expect(at(history)).toEqual([]);
  });

  it('a phone carrier that exits in Palermo: one false alarm a day', () => {
    const history = DAYS.flatMap((d) => [signIn('milan', d, '08:45'), via('palermo', d, '09:15', '151.38.0.20')]);
    expect(at(history)).toHaveLength(20);
  });

  it('a carrier that changes address every day: a notice for each', () => {
    const world = new World();
    for (const d of DAYS) {
      world.replay('mario', [signIn('milan', d, '08:45'), via('palermo', d, '09:15', `151.38.1.${d + 1}`)]);
    }
    expect([world.alerts.size, world.notices]).toEqual([20, 20]);
  });

  /** Each user's days in turn. Returns how many alerts and how many notices. */
  const month = (users: string[], history: (d: number) => SignIn[], world = new World()) => {
    for (const d of DAYS) for (const u of users) world.replay(u, history(d));
    return [world.alerts.size, world.notices];
  };
  const switching = (d: number) => [signIn('milan', d, '08:45'), via('amsterdam', d, '09:00', IP.amsterdam)];
  const team = ['anna', 'bruno', 'carla', 'dario'];

  it('a personal VPN in Amsterdam: one notice, nothing once confirmed', () => {
    expect(month(['mario'], switching)).toEqual([20, 1]);
    const world = new World();
    world.confirmed.set('mario', [{ pairKey: 'it/milan~nl/amsterdam', expiresAt: new Date('2026-09-01') }]);
    expect(month(['mario'], switching, world)).toEqual([0, 0]);
  });

  it('a company VPN nobody marked, switched on after the office: one notice', () => {
    expect(month(team, switching)).toEqual([80, 1]);
    expect(month(team, switching, new World({ vpnRanges: [IP.amsterdam] }))).toEqual([0, 0]);
  });

  it('the same VPN switched on first thing in the morning: quiet', () => {
    expect(month(team, (d) => [via('amsterdam', d, '09:00', IP.amsterdam)])).toEqual([0, 0]);
  });

  it('a team behind one office address, one account used from Lagos: found', () => {
    const world = new World();
    for (const user of team) world.replay(user, [signIn('milan', 0, '08:45')]);
    expect(world.replay('anna', [signIn('milan', 1, '09:00'), signIn('lagos', 1, '09:05')])).toHaveLength(1);
    expect(world.notices).toBe(1);
  });

  it('a real flight to London and back, signing in at both airports: quiet', () => {
    const history = [
      signIn('milan', 0, '06:30'),
      signIn('london', 0, '09:40'),
      signIn('london', 2, '17:00'),
      signIn('milan', 2, '22:15'),
    ];
    expect(at(history)).toEqual([]);
  });

  it('a traveller across three continents: quiet', () => {
    const history = [
      signIn('milan', 0, '18:00'),
      signIn('newYork', 1, '04:00'),
      signIn('newYork', 3, '20:00'),
      signIn('tokyo', 4, '16:00'),
      signIn('singapore', 6, '03:00'),
      signIn('milan', 7, '09:00'),
    ];
    expect(at(history)).toEqual([]);
  });

  it('plane wifi that exits in New York on a Milan to London flight: one false alarm', () => {
    const history = [signIn('milan', 0, '07:00'), via('newYork', 0, '07:40', '8.8.4.4')];
    expect(at(history)).toHaveLength(1);
  });

  it('an attacker from Lagos for five days during office hours: found the first day', () => {
    const history = [0, 1, 2, 3, 4].flatMap((d) => [
      signIn('milan', d, '09:00'),
      signIn('lagos', d, '11:00'),
      signIn('milan', d, '16:00'),
    ]);
    const world = new World();
    expect(world.replay('mario', history)).toHaveLength(5);
    expect(world.notices).toBe(1);
  });

  it('an attacker who signs in only at night from Lagos: missed', () => {
    // Office until 17:00, attacker at 23:30, office again at 09:00: 4600 km in 6.5 hours.
    const history = DAYS.flatMap((d) => [signIn('milan', d, '17:00'), signIn('lagos', d, '23:30')]);
    expect(at(history)).toEqual([]);
  });

  it('an attacker using an exit in the same country: missed', () => {
    const history = [signIn('milan', 0, '09:00'), via('rome', 0, '09:01', '151.38.0.99')];
    expect(at(history)).toEqual([]);
    expect(CITY.rome.accuracyKm).toBe(100);
  });

  it('a shared account used from two offices: one alert a day, none once excluded', () => {
    const history = DAYS.flatMap((d) => [signIn('milan', d, '09:00'), signIn('london', d, '09:10')]);
    expect(at(history, 'root')).toHaveLength(20);
    const world = new World();
    world.excluded.push('root');
    expect(world.replay('root', history)).toEqual([]);
  });
});
