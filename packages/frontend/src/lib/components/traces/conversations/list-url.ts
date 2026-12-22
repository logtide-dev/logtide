import type { ConversationSortBy } from '$lib/api/traces';

/** What the conversations list keeps in the address bar, beside the scope. */
export interface ConversationListState {
  q: string;
  service: string;
  model: string;
  errorsOnly: boolean;
  sortBy: ConversationSortBy;
  sortOrder: 'asc' | 'desc';
  /** 1-based. */
  page: number;
}

const SORTS: ConversationSortBy[] = ['lastAt', 'turns', 'calls', 'tokens', 'errors'];

export function readListState(url: URL): ConversationListState {
  const p = url.searchParams;
  const sort = p.get('sort') as ConversationSortBy;
  const page = Number(p.get('page'));
  return {
    q: p.get('q')?.trim() ?? '',
    service: p.get('service') ?? '',
    model: p.get('model') ?? '',
    errorsOnly: p.get('errors') === '1',
    sortBy: SORTS.includes(sort) ? sort : 'lastAt',
    sortOrder: p.get('order') === 'asc' ? 'asc' : 'desc',
    page: Number.isInteger(page) && page > 1 ? page : 1,
  };
}

/** `url` with `patch` applied; defaults are left out, and anything but a page change goes back to page 1. */
export function writeListState(url: URL, patch: Partial<ConversationListState>): URL {
  const next = { ...readListState(url), page: 1, ...patch };
  const out = new URL(url);
  const set = (key: string, value: string, fallback = '') => {
    if (value === fallback) out.searchParams.delete(key);
    else out.searchParams.set(key, value);
  };
  set('q', next.q);
  set('service', next.service);
  set('model', next.model);
  set('errors', next.errorsOnly ? '1' : '');
  set('sort', next.sortBy, 'lastAt');
  set('order', next.sortOrder, 'desc');
  set('page', String(next.page), '1');
  return out;
}
