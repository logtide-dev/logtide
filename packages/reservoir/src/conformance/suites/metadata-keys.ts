// Metadata key discovery conformance (plan D6, Wave D ruling C4): the most
// recent `sampleSize` logs of the range, top-level keys plus one nested level
// of plain objects (child names with a dot included), one occurrence per log
// and key, occurrences desc then key byte order, at most DISCOVER_MAX_KEYS.

import { describe, expect, it } from 'vitest';
import { DISCOVER_MAX_KEYS } from '../../core/constants.js';
import type { MetadataKeyOccurrence } from '../../core/types.js';
import type { ConformanceContext } from '../harness.js';
import { minutes, PROJECT_A, PROJECT_B, PROJECT_C, PROJECT_D, WINDOW } from '../corpus.js';

const compact = (keys: MetadataKeyOccurrence[]): string[] => keys.map((k) => `${k.key} ${k.occurrences}`);

export function describeMetadataKeysConformance(ctx: ConformanceContext): void {
  describe('metadata keys', () => {
    it('D01 every key of the window with its occurrences', async () => {
      const keys = await ctx.subject().discoverMetadataKeys({ projectId: PROJECT_A, ...WINDOW });
      expect(compact(keys)).toEqual([
        'env 24', 'hostname 24', 'status 4', 'region 3', 'amount 2', 'geo.city 2', 'http.method 2', 'ok 2',
        'disk.path 1', 'geo.coords 1', 'note 1', 'reason 1', 'retries 1', 'tags 1', 'user.id 1', 'user.name 1',
      ]);
    });

    it('D02 the sample is the most recent logs', async () => {
      const keys = await ctx.subject().discoverMetadataKeys({ projectId: PROJECT_A, ...WINDOW, sampleSize: 5 });
      expect(compact(keys)).toEqual(['hostname 5', 'env 4', 'geo.city 2', 'geo.coords 1']);
    });

    it('D03 another project only sees its own keys', async () => {
      const keys = await ctx.subject().discoverMetadataKeys({ projectId: PROJECT_B, ...WINDOW });
      expect(compact(keys)).toEqual(['env 2', 'hostname 2']);
    });

    it('D04 a project list covers every listed project', async () => {
      const keys = await ctx.subject().discoverMetadataKeys({ projectId: [PROJECT_A, PROJECT_B], ...WINDOW });
      expect(compact(keys).slice(0, 3)).toEqual(['env 26', 'hostname 26', 'status 4']);
    });

    it('D05 child keys with a dot in their own name are listed under their parent', async () => {
      const keys = await ctx.subject().discoverMetadataKeys({ projectId: PROJECT_C, from: minutes(0), to: minutes(1) });
      expect(compact(keys)).toEqual(['http.method 1', 'otel.k8s.pod.name 1', 'otel.service.name 1']);
    });

    it('D06 at most DISCOVER_MAX_KEYS keys, the first in key byte order on a tie', async () => {
      // L94 alone: 600 top-level keys k000 to k599, one occurrence each.
      const keys = await ctx.subject().discoverMetadataKeys({ projectId: PROJECT_C, from: minutes(2), to: minutes(3) });
      expect(DISCOVER_MAX_KEYS).toBe(500);
      expect(compact(keys)).toEqual(Array.from({ length: DISCOVER_MAX_KEYS }, (_, i) => `k${String(i).padStart(3, '0')} 1`));
    });

    it('D07 the cap applies after counting over the whole sample', async () => {
      const keys = await ctx.subject().discoverMetadataKeys({ projectId: PROJECT_C, from: minutes(0), to: minutes(3) });
      expect(keys).toHaveLength(DISCOVER_MAX_KEYS);
      expect(compact(keys).slice(0, 4)).toEqual(['http.method 1', 'k000 1', 'k001 1', 'k002 1']);
      expect(compact(keys).at(-1)).toBe('k498 1');
    });

    it('D08 only the logs of the asked service', async () => {
      const keys = await ctx.subject().discoverMetadataKeys({ projectId: PROJECT_D, ...WINDOW, service: 'collector' });
      expect(compact(keys)).toEqual(['resource.host.name 2', 'resource.service.name 2', 'otel.body.http.route 1', 'otel.body.user 1']);
    });

    it('D09 the service filter applies before the sample, so a quiet service is not lost', async () => {
      // Every newer log of the project belongs to another service.
      const keys = await ctx.subject().discoverMetadataKeys({ projectId: PROJECT_D, ...WINDOW, service: 'collector', sampleSize: 1 });
      expect(compact(keys)).toEqual(['resource.host.name 1', 'resource.service.name 1']);
    });

    it('D10 a service list, and a service nobody uses', async () => {
      const keys = await ctx.subject().discoverMetadataKeys({ projectId: PROJECT_A, ...WINDOW, service: ['billing', 'cron'] });
      expect(compact(keys)).toEqual(['hostname 3', 'amount 2', 'env 2', 'ok 2', 'note 1', 'reason 1']);
      await expect(ctx.subject().discoverMetadataKeys({ projectId: PROJECT_A, ...WINDOW, service: 'nobody' })).resolves.toEqual([]);
    });

    it('D11 a deeper key spells out nested objects', async () => {
      const keys = await ctx.subject().discoverMetadataKeys({ projectId: PROJECT_D, ...WINDOW, service: 'collector', depth: 3 });
      expect(compact(keys)).toEqual(['resource.host.name 2', 'resource.service.name 2', 'otel.body.http.route 1', 'otel.body.user.id 1']);
    });

    it('D13 only the logs of the asked minutes, whatever instant of them is given', async () => {
      const all = await ctx.subject().discoverMetadataKeys({ projectId: PROJECT_D, ...WINDOW, service: 'api' });
      const at = new Date(minutes(35).getTime() + 30_000);
      const keys = await ctx.subject().discoverMetadataKeys({ projectId: PROJECT_D, ...WINDOW, service: 'api', minutes: [at] });
      expect(compact(keys)).toEqual(['note 1']);
      const every = [32, 33, 34, 35].map(minutes);
      expect(await ctx.subject().discoverMetadataKeys({ projectId: PROJECT_D, ...WINDOW, service: 'api', minutes: every })).toEqual(all);
      expect(await ctx.subject().discoverMetadataKeys({ projectId: [PROJECT_A, PROJECT_D], ...WINDOW, minutes: [at], service: 'api' })).toEqual(keys);
      await expect(ctx.subject().discoverMetadataKeys({ projectId: PROJECT_D, ...WINDOW, minutes: [] })).resolves.toEqual([]);
      await expect(
        ctx.subject().discoverMetadataKeys({ projectId: PROJECT_D, ...WINDOW, minutes: Array.from({ length: 61 }, () => at) }),
      ).rejects.toThrow(RangeError);
    });

    it('D14 when each service last wrote, newest first', async () => {
      const { services, complete } = await ctx.subject().getServiceActivity({ projectId: PROJECT_D, from: minutes(30), to: minutes(38), minutes: 2 });
      expect(complete).toBe(true);
      expect(services.map((s) => [s.service, ...s.minutes.map((m) => (m.getTime() - minutes(0).getTime()) / 60_000)])).toEqual([
        ['web', 38, 37], ['api', 35, 34], ['collector', 31, 30],
      ]);
    });

    it('D15 the range is made of whole minutes, projects are joined and the limit keeps the most recent', async () => {
      const inside = (n: number) => new Date(minutes(n).getTime() + 20_000);
      const { services } = await ctx.subject().getServiceActivity({ projectId: PROJECT_D, from: inside(31), to: inside(32) });
      expect(services.map((s) => s.service)).toEqual(['api', 'collector']);
      const joined = await ctx.subject().getServiceActivity({ projectId: [PROJECT_A, PROJECT_D], ...WINDOW });
      const names = (await ctx.subject().distinct({ field: 'service', projectId: [PROJECT_A, PROJECT_D], ...WINDOW })).values;
      expect(joined.services.map((s) => s.service).sort()).toEqual([...names].sort());
      const [newest] = (await ctx.subject().getServiceActivity({ projectId: [PROJECT_A, PROJECT_D], ...WINDOW, limit: 1 })).services;
      expect(newest).toEqual(joined.services[0]);
      await expect(ctx.subject().getServiceActivity({ projectId: [], ...WINDOW })).resolves.toEqual({ services: [], complete: true });
    });

    it('D12 a log counts once per path, and arrays are not entered', async () => {
      const keys = await ctx.subject().discoverMetadataKeys({ projectId: PROJECT_D, ...WINDOW, service: 'api', depth: 3 });
      expect(compact(keys)).toEqual(['a.b.c 2', 'errors 1', 'list.0 1', 'note 1', 'tags 1', 'user.name 1']);
    });
  });
}
