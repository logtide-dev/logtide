export interface CompareParams {
  a: string;
  b: string;
  project: string;
  changed: boolean;
  errors: boolean;
}

/** The compare page state from its query string. Same project fallback as the detail page. */
export function parseCompareParams(params: URLSearchParams): CompareParams {
  return {
    a: params.get('a') ?? '',
    b: params.get('b') ?? '',
    project: params.get('project') || params.get('projectId') || '',
    changed: params.get('changed') === '1',
    errors: params.get('errors') === '1',
  };
}

/** Path and query with the two filters written (or dropped when off); every other param is kept. */
export function withCompareFilters(url: URL, filters: { changed: boolean; errors: boolean }): string {
  const next = new URL(url);
  for (const [key, on] of [['changed', filters.changed], ['errors', filters.errors]] as const) {
    if (on) next.searchParams.set(key, '1');
    else next.searchParams.delete(key);
  }
  return `${next.pathname}${next.search}`;
}
