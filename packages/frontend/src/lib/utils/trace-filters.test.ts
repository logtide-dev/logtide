import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  parseTraceFilters,
  writeTraceFilters,
  toListQuery,
  toFacetsQuery,
  toVolumeQuery,
  activeFilterChips,
  rememberTraceListState,
  readTraceListState,
  PAGE_SIZES,
  DEFAULT_PAGE_SIZE,
  PAGE_SIZE_STORAGE_KEY,
} from './trace-filters';

const url = (qs: string) => new URL(`http://localhost/dashboard/traces${qs}`);
const range = { from: new Date('2026-10-22T10:00:00.000Z'), to: new Date('2026-10-22T11:00:00.000Z') };

describe('trace filters url state', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('exports the page size constants', () => {
    expect(PAGE_SIZES).toEqual([50, 100, 200]);
    expect(DEFAULT_PAGE_SIZE).toBe(50);
    expect(PAGE_SIZE_STORAGE_KEY).toBe('logtide_traces_page_size');
  });

  it('parseTraceFilters applies defaults', () => {
    expect(parseTraceFilters(url(''))).toEqual({
      services: [],
      sortBy: 'start_time',
      sortOrder: 'desc',
      page: 1,
      tab: 'traces',
      pageSize: 50,
      view: 'list',
    });
  });

  it('parseTraceFilters reads every param', () => {
    const f = parseTraceFilters(
      url(
        '?service=api&operation=GET%20%2Fa&rootOperation=POST%20%2Fb&status=errors&minDuration=10&maxDuration=500&attr=a%3Ab&sortBy=duration&sortOrder=asc&page=3&tab=operations&peek=t1&view=v-9&size=100'
      )
    );
    expect(f).toEqual({
      service: 'api',
      services: ['api'],
      operation: 'GET /a',
      rootOperation: 'POST /b',
      status: 'errors',
      minDuration: 10,
      maxDuration: 500,
      attr: 'a:b',
      sortBy: 'duration',
      sortOrder: 'asc',
      page: 3,
      tab: 'operations',
      peek: 't1',
      viewId: 'v-9',
      pageSize: 100,
      view: 'list',
    });
  });

  it('parseTraceFilters drops invalid sortBy, negative durations and page 0', () => {
    const f = parseTraceFilters(
      url('?sortBy=foo&sortOrder=up&minDuration=-5&maxDuration=abc&page=0&status=weird&tab=grid')
    );
    expect(f.sortBy).toBe('start_time');
    expect(f.sortOrder).toBe('desc');
    expect(f.minDuration).toBeUndefined();
    expect(f.maxDuration).toBeUndefined();
    expect(f.page).toBe(1);
    expect(f.status).toBeUndefined();
    expect(f.tab).toBe('traces');
    expect(parseTraceFilters(url('?page=2.5')).page).toBe(1);
  });

  it('two service params parse to services with service the first', () => {
    const f = parseTraceFilters(url('?service=checkout&service=cart'));
    expect(f.services).toEqual(['checkout', 'cart']);
    expect(f.service).toBe('checkout');
    expect(parseTraceFilters(url('?service=checkout')).service).toBe('checkout');
    expect(parseTraceFilters(url('?service=%20&service=x')).services).toEqual(['x']);
  });

  it('view=map reads as tab map, view=list as tab traces, neither is a view id', () => {
    const map = parseTraceFilters(url('?view=map'));
    expect(map.tab).toBe('map');
    expect(map.view).toBe('map');
    expect(map.viewId).toBeUndefined();
    const list = parseTraceFilters(url('?view=list'));
    expect(list.tab).toBe('traces');
    expect(list.viewId).toBeUndefined();
    expect(parseTraceFilters(url('?view=abc')).viewId).toBe('abc');
    expect(parseTraceFilters(url('?tab=map')).view).toBe('map');
  });

  it('size: invalid falls back to 50, 200 is kept, the stored size only fills a missing param', () => {
    expect(parseTraceFilters(url('?size=7')).pageSize).toBe(50);
    expect(parseTraceFilters(url('?size=7'), 200).pageSize).toBe(50);
    expect(parseTraceFilters(url('?size=200')).pageSize).toBe(200);
    expect(parseTraceFilters(url(''), 100).pageSize).toBe(100);
    expect(parseTraceFilters(url('?size=50'), 100).pageSize).toBe(50);
    expect(parseTraceFilters(url(''), 33).pageSize).toBe(50);
  });

  it('writeTraceFilters omits defaults', () => {
    const out = writeTraceFilters(url('?sortBy=duration&page=2&tab=map&size=100&peek=x&view=v1'), {
      sortBy: 'start_time',
      sortOrder: 'desc',
      page: 1,
      tab: 'traces',
      pageSize: 50,
      peek: undefined,
      viewId: undefined,
      services: [],
      rootOperation: undefined,
    });
    expect(out.search).toBe('');
  });

  it('writeTraceFilters writes non default values', () => {
    const out = writeTraceFilters(url(''), {
      status: 'ok',
      sortBy: 'duration',
      sortOrder: 'asc',
      page: 4,
      tab: 'map',
      minDuration: 0,
      peek: 't9',
      viewId: 'sv1',
      rootOperation: 'GET /x',
      pageSize: 200,
    });
    const p = out.searchParams;
    expect(p.get('status')).toBe('ok');
    expect(p.get('sortBy')).toBe('duration');
    expect(p.get('sortOrder')).toBe('asc');
    expect(p.get('page')).toBe('4');
    expect(p.get('tab')).toBe('map');
    expect(p.get('minDuration')).toBe('0');
    expect(p.get('peek')).toBe('t9');
    expect(p.get('view')).toBe('sv1');
    expect(p.get('rootOperation')).toBe('GET /x');
    expect(p.get('size')).toBe('200');
  });

  it('round trips tab, peek, view, rootOperation and size', () => {
    const written = writeTraceFilters(url(''), {
      tab: 'operations',
      peek: 'abc',
      viewId: 'v1',
      rootOperation: 'GET /a',
      pageSize: 100,
    });
    const f = parseTraceFilters(written);
    expect(f.tab).toBe('operations');
    expect(f.peek).toBe('abc');
    expect(f.viewId).toBe('v1');
    expect(f.rootOperation).toBe('GET /a');
    expect(f.pageSize).toBe(100);
  });

  it('writing tab traces removes tab and a legacy view=map', () => {
    expect(writeTraceFilters(url('?tab=map'), { tab: 'traces' }).search).toBe('');
    const out = writeTraceFilters(url('?view=map'), { tab: 'traces' });
    expect(out.searchParams.has('view')).toBe(false);
    expect(out.searchParams.has('tab')).toBe(false);
  });

  it('writing tab keeps a saved view id', () => {
    const out = writeTraceFilters(url('?view=sv1'), { tab: 'map' });
    expect(out.searchParams.get('view')).toBe('sv1');
    expect(out.searchParams.get('tab')).toBe('map');
  });

  it('services are written as repeated params and replace the legacy service', () => {
    const out = writeTraceFilters(url('?service=old'), { services: ['a', 'b'] });
    expect(out.searchParams.getAll('service')).toEqual(['a', 'b']);
    const cleared = writeTraceFilters(out, { services: [] });
    expect(cleared.searchParams.has('service')).toBe(false);
  });

  it('a legacy single service patch still works', () => {
    expect(writeTraceFilters(url('?service=a&service=b'), { service: 'c' }).searchParams.getAll('service')).toEqual([
      'c',
    ]);
    expect(writeTraceFilters(url('?service=a'), { service: undefined }).search).toBe('');
  });

  it('the legacy view field maps onto tab', () => {
    const map = writeTraceFilters(url(''), { view: 'map' });
    expect(map.searchParams.get('tab')).toBe('map');
    expect(writeTraceFilters(map, { view: 'list' }).search).toBe('');
  });

  it('service, operation and attr with spaces, quotes, colons and unicode round trip', () => {
    const input = {
      services: ['Checkout API'],
      operation: 'POST /orders "v2": 100% done',
      attr: 'http.route:"/a b/ü" -user.name:"o\'brien"',
    };
    const written = writeTraceFilters(url(''), input);
    const parsed = parseTraceFilters(new URL(written.href));
    expect(parsed.services).toEqual(input.services);
    expect(parsed.operation).toBe(input.operation);
    expect(parsed.attr).toBe(input.attr);
  });

  it('an awkward root operation and a comma service survive write and parse', () => {
    const op = 'GET /a?b=c&d#e,f "q" 100%_';
    const written = writeTraceFilters(url('?project=p1'), { rootOperation: op, services: ['a,b', 'c'] });
    const parsed = parseTraceFilters(new URL(written.href));
    expect(parsed.rootOperation).toBe(op);
    expect(parsed.services).toEqual(['a,b', 'c']);
    expect(written.searchParams.get('project')).toBe('p1');
  });

  it('writeTraceFilters leaves project and range params untouched', () => {
    const base = url('?project=p1&range=7d&from=a&to=b&service=x');
    const out = writeTraceFilters(base, { services: [], page: 2 });
    expect(out.searchParams.get('project')).toBe('p1');
    expect(out.searchParams.get('range')).toBe('7d');
    expect(out.searchParams.get('from')).toBe('a');
    expect(out.searchParams.get('to')).toBe('b');
    expect(out.searchParams.has('service')).toBe(false);
  });

  it('toListQuery maps status errors to error=true and ok to false', () => {
    const base = parseTraceFilters(url(''));
    expect(toListQuery({ ...base, status: 'errors' }, range, 'p1').error).toBe(true);
    expect(toListQuery({ ...base, status: 'ok' }, range, 'p1').error).toBe(false);
    expect(toListQuery(base, range, 'p1').error).toBeUndefined();
  });

  it('toListQuery maps filters, range and paging', () => {
    const f = parseTraceFilters(
      url(
        '?service=api&service=web&operation=op&rootOperation=GET%20%2Fr&minDuration=5&maxDuration=9&attr=a%3Ab&sortBy=duration&sortOrder=asc&page=3&size=100'
      )
    );
    expect(toListQuery(f, range, 'p1')).toEqual({
      projectId: 'p1',
      from: '2026-10-22T10:00:00.000Z',
      to: '2026-10-22T11:00:00.000Z',
      limit: 100,
      offset: 200,
      rootService: ['api', 'web'],
      operation: 'op',
      operationExact: 'GET /r',
      minDurationMs: 5,
      maxDurationMs: 9,
      attr: 'a:b',
      sortBy: 'duration',
      sortOrder: 'asc',
    });
  });

  it('toListQuery sends the page size as limit and no rootService without services', () => {
    const q = toListQuery(parseTraceFilters(url('?size=200')), range, 'p1');
    expect(q.limit).toBe(200);
    expect(q.rootService).toBeUndefined();
    expect(q.operationExact).toBeUndefined();
  });

  it('toListQuery keeps the legacy page size argument and service filter for the old explorer', () => {
    const f = parseTraceFilters(url('?service=api&page=3'));
    const q = toListQuery(f, range, 'p1', 25);
    expect(q.limit).toBe(25);
    expect(q.offset).toBe(50);
    expect(q.service).toBe('api');
    expect(q.rootService).toBeUndefined();
  });

  it('toFacetsQuery carries the filters but no sort or paging', () => {
    const f = parseTraceFilters(url('?service=api&rootOperation=GET%20%2Fr&status=errors&attr=a%3Ab&page=2&sortBy=duration'));
    const q = toFacetsQuery(f, range, 'p1', 100);
    expect(q).toEqual({
      projectId: 'p1',
      from: '2026-10-22T10:00:00.000Z',
      to: '2026-10-22T11:00:00.000Z',
      limit: 100,
      rootService: ['api'],
      operationExact: 'GET /r',
      error: true,
      attr: 'a:b',
    });
  });

  it('toVolumeQuery omits status, duration, rootOperation and attr', () => {
    const f = parseTraceFilters(
      url('?service=api&operation=op&rootOperation=r&status=errors&minDuration=5&maxDuration=9&attr=a%3Ab')
    );
    expect(toVolumeQuery(f, range, 'p1')).toEqual({
      projectId: 'p1',
      from: '2026-10-22T10:00:00.000Z',
      to: '2026-10-22T11:00:00.000Z',
      rootService: ['api'],
      operation: 'op',
    });
    expect(toVolumeQuery(parseTraceFilters(url('')), range, 'p1')).toEqual({
      projectId: 'p1',
      from: '2026-10-22T10:00:00.000Z',
      to: '2026-10-22T11:00:00.000Z',
    });
  });

  it('activeFilterChips labels and clear patches', () => {
    expect(activeFilterChips(parseTraceFilters(url('')))).toEqual([]);
    const f = parseTraceFilters(
      url('?service=api&service=web&rootOperation=GET%20%2Fr&operation=db&status=errors&minDuration=10&maxDuration=500')
    );
    const chips = activeFilterChips(f);
    expect(chips.map((c) => c.label)).toEqual([
      'Service: api',
      'Service: web',
      'Root operation: GET /r',
      'Operation: db',
      'Errors only',
      'Duration: 10 ms to 500 ms',
    ]);
    expect(new Set(chips.map((c) => c.id)).size).toBe(chips.length);
    expect(chips[0].clear).toEqual({ services: ['web'] });
    expect(chips[1].clear).toEqual({ services: ['api'] });
    expect(chips[2].clear).toEqual({ rootOperation: undefined });
    expect(chips[3].clear).toEqual({ operation: undefined });
    expect(chips[4].clear).toEqual({ status: undefined });
    expect(chips[5].clear).toEqual({ minDuration: undefined, maxDuration: undefined });
  });

  it('activeFilterChips labels one sided duration ranges and ok status', () => {
    const labels = (qs: string) => activeFilterChips(parseTraceFilters(url(qs))).map((c) => c.label);
    expect(labels('?minDuration=1000')).toEqual(['Duration: over 1,000 ms']);
    expect(labels('?maxDuration=50')).toEqual(['Duration: under 50 ms']);
    expect(labels('?status=ok')).toEqual(['OK only']);
  });

  it('remembers and reads the list state', () => {
    rememberTraceListState('?project=p1&service=api');
    expect(readTraceListState()).toBe('?project=p1&service=api');
  });

  it('rememberTraceListState drops peek', () => {
    rememberTraceListState('?peek=t1&tab=operations');
    expect(readTraceListState()).toBe('?tab=operations');
    rememberTraceListState('?peek=t1');
    expect(readTraceListState()).toBe('');
  });

  it('readTraceListState returns null when sessionStorage throws', () => {
    vi.stubGlobal('sessionStorage', {
      getItem: () => {
        throw new Error('blocked');
      },
      setItem: () => {
        throw new Error('blocked');
      },
    });
    expect(readTraceListState()).toBeNull();
    expect(() => rememberTraceListState('?a=b')).not.toThrow();
  });
});
