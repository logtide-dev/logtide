/**
 * Stands in for sources/snapshot.ts in the tests of what is built on top of
 * it: the sources and names a test hands out, whatever the window.
 */
export interface FakeSource {
  value: string;
  projectIds: string[];
  lastSeen: Date;
  metricCount: number;
  co: Record<string, string[]>;
}

/** `ask` answers per key like a read of every point: `{ key, projectId, excludeMetricPrefixes? }` to `{ sources }`. */
export function fakeSnapshotModule(
  ask: (params: { key: string; projectId: string[]; only?: { key: string; value: string } }) => Promise<{ sources: FakeSource[] } | undefined>,
  names: () => string[] = () => [],
) {
  return {
    loadSourceSnapshot: async (scope: { projectIds: string[] }, only?: { key: string; value: string }) => {
      const empty = scope.projectIds.length === 0;
      const read = async (key: string) => (empty ? [] : ((await ask({ key, projectId: scope.projectIds, only }))?.sources ?? []));
      const byKey: Record<string, FakeSource[]> = { 'host.name': await read('host.name'), 'service.name': await read('service.name') };
      return {
        sources: (key: string, options: { only?: string } = {}) =>
          byKey[key].filter((s) => options.only === undefined || s.value === options.only),
        metricNames: () => names(),
      };
    },
  };
}
