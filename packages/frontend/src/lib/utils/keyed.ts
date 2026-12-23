/**
 * Keys for a keyed `{#each}` over data that hosts decide. Svelte throws
 * `each_key_duplicate` and the whole page goes down when two rows share a key,
 * so a repeated identity gets a counter instead. The parts are JSON encoded:
 * `['ab', 'c']` and `['a', 'bc']` stay different.
 */
export function keyed<T>(items: readonly T[], identity: (item: T) => unknown): Array<{ key: string; item: T }> {
  const seen = new Map<string, number>();
  return items.map((item) => {
    const base = JSON.stringify(identity(item)) ?? '';
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return { key: n === 0 ? base : `${base}#${n}`, item };
  });
}
