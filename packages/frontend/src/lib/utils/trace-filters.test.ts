import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  parseTraceFilters,
  writeTraceFilters,
  toListQuery,
  toFacetsQuery,
  toVolumeQuery,
  toSpanQuery,
  toAggregateQuery,
  toHeatmapQuery,
  toSpanListQuery,
  activeFilterChips,
  rememberTraceListState,
  readTraceListState,
  traceListHref,
  legacyTraceViewUrl,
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
      touches: [],
      sortBy: 'start_time',
      sortOrder: 'desc',
      page: 1,
      tab: 'traces',
      pageSize: 50,
      groupBy: [],
      measure: 'count',
      viz: 'series',
      kinds: [],
      spansOpen: false,
      spanStatuses: [],
    });
  });

  it('parseTraceFilters reads every param', () => {
    const f = parseTraceFilters(
      url(
        '?service=api&operation=GET%20%2Fa&rootOperation=POST%20%2Fb&status=errors&minDuration=10&maxDuration=500&attr=a%3Ab&sortBy=duration&sortOrder=asc&page=3&tab=operations&peek=t1&view=v-9&size=100'
      )
    );
    expect(f).toEqual({
      services: ['api'],
      touches: [],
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
      groupBy: [],
      measure: 'count',
      viz: 'series',
      kinds: [],
      spansOpen: false,
      spanStatuses: [],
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

  it('two service params parse to services', () => {
    const f = parseTraceFilters(url('?service=checkout&service=cart'));
    expect(f.services).toEqual(['checkout', 'cart']);
    expect(parseTraceFilters(url('?service=%20&service=x')).services).toEqual(['x']);
  });

  it('view=map reads as tab map, view=list as tab traces, neither is a view id', () => {
    const map = parseTraceFilters(url('?view=map'));
    expect(map.tab).toBe('map');
    expect(map.viewId).toBeUndefined();
    const list = parseTraceFilters(url('?view=list'));
    expect(list.tab).toBe('traces');
    expect(list.viewId).toBeUndefined();
    expect(parseTraceFilters(url('?view=abc')).viewId).toBe('abc');
    expect(parseTraceFilters(url('?tab=map')).tab).toBe('map');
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
      touches: [],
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
    expect(out.pathname).toBe('/dashboard/traces/service-map');
    expect(p.has('tab')).toBe(false);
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
    expect(out.pathname).toBe('/dashboard/traces/service-map');
  });

  it('services are written as repeated params and replace the existing ones', () => {
    const out = writeTraceFilters(url('?service=old'), { services: ['a', 'b'] });
    expect(out.searchParams.getAll('service')).toEqual(['a', 'b']);
    const cleared = writeTraceFilters(out, { services: [] });
    expect(cleared.searchParams.has('service')).toBe(false);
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

  it('toVolumeQuery carries every filter of the list, without sort or paging', () => {
    const f = parseTraceFilters(
      url('?service=api&operation=op&rootOperation=r&status=errors&minDuration=5&maxDuration=9&attr=a%3Ab')
    );
    expect(toVolumeQuery(f, range, 'p1')).toEqual({
      projectId: 'p1',
      from: '2026-10-22T10:00:00.000Z',
      to: '2026-10-22T11:00:00.000Z',
      rootService: ['api'],
      operation: 'op',
      operationExact: 'r',
      error: true,
      minDurationMs: 5,
      maxDurationMs: 9,
      attr: 'a:b',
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
    rememberTraceListState(url('?project=p1&service=api'));
    expect(readTraceListState()).toBe('/dashboard/traces?project=p1&service=api');
  });

  it('rememberTraceListState drops peek', () => {
    rememberTraceListState(url('/operations?peek=t1&project=p1'));
    expect(readTraceListState()).toBe('/dashboard/traces/operations?project=p1');
    rememberTraceListState(url('?peek=t1'));
    expect(readTraceListState()).toBe('/dashboard/traces');
  });

  it('traceListHref goes back to the remembered page, else to the list of the project', () => {
    sessionStorage.clear();
    expect(traceListHref('p 1')).toBe('/dashboard/traces?project=p%201');
    expect(traceListHref()).toBe('/dashboard/traces');
    rememberTraceListState(url('/analyze?project=p1&gb=service'));
    expect(traceListHref('p2')).toBe('/dashboard/traces/analyze?project=p1&gb=service');
    sessionStorage.setItem('logtide_traces_list_state', '?project=p1');
    expect(traceListHref('p2')).toBe('/dashboard/traces?project=p1');
  });

  it('sends links with the view in the query to the page of the view, filters kept', () => {
    const target = (qs: string) => {
      const u = legacyTraceViewUrl(url(qs));
      return u && u.pathname + u.search;
    };
    expect(target('?project=p1&tab=map&service=api')).toBe('/dashboard/traces/service-map?project=p1&service=api');
    expect(target('?tab=operations&opService=a')).toBe('/dashboard/traces/operations?opService=a');
    expect(target('?tab=analyze&gb=service')).toBe('/dashboard/traces/analyze?gb=service');
    expect(target('?view=map')).toBe('/dashboard/traces/service-map');
    expect(target('?tab=traces&view=sv1')).toBe('/dashboard/traces?view=sv1');
    expect(target('?project=p1&view=sv1')).toBeNull();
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
    expect(() => rememberTraceListState(url('?a=b'))).not.toThrow();
  });
  it('opService round-trips through the URL and stays out of every request key', () => {
    const f = parseTraceFilters(url('?tab=operations&opService=payments-worker'));
    expect(f.opService).toBe('payments-worker');
    expect(f.services).toEqual([]);
    expect(writeTraceFilters(url('?tab=operations'), { opService: 'a b' }).searchParams.get('opService')).toBe('a b');
    expect(writeTraceFilters(url('?opService=x'), { opService: undefined }).searchParams.has('opService')).toBe(false);
    expect(toListQuery(f, range, 'p1')).not.toHaveProperty('opService');
    expect(toListQuery(f, range, 'p1')).not.toHaveProperty('rootService');
    expect(toVolumeQuery(f, range, 'p1')).not.toHaveProperty('rootService');
  });
});

describe('analyze url state', () => {
  it('the analyze view round trips', () => {
    expect(parseTraceFilters(url('/analyze')).tab).toBe('analyze');
    expect(writeTraceFilters(url(''), { tab: 'analyze' }).pathname).toBe('/dashboard/traces/analyze');
  });

  it('three gb params parse to two and duplicates are dropped', () => {
    expect(parseTraceFilters(url('?gb=service&gb=attr:http.route&gb=kind')).groupBy).toEqual([
      'service',
      'attr:http.route',
    ]);
    expect(parseTraceFilters(url('?gb=service&gb=service&gb=kind')).groupBy).toEqual(['service', 'kind']);
  });

  it('an attribute key with a comma survives write then parse', () => {
    const next = writeTraceFilters(url('?tab=analyze'), { groupBy: ['attr:a,b c', 'attr:http.route'] });
    expect(next.searchParams.getAll('gb')).toEqual(['attr:a,b c', 'attr:http.route']);
    expect(parseTraceFilters(next).groupBy).toEqual(['attr:a,b c', 'attr:http.route']);
  });

  it('writing groupBy replaces the old values and an empty list removes them', () => {
    const next = writeTraceFilters(url('?gb=service&gb=kind'), { groupBy: ['status'] });
    expect(next.searchParams.getAll('gb')).toEqual(['status']);
    expect(writeTraceFilters(next, { groupBy: [] }).searchParams.has('gb')).toBe(false);
  });

  it('defaults are omitted from the URL', () => {
    const next = writeTraceFilters(url('?measure=p95&viz=table&spans=1&span=x&kind=SERVER'), {
      measure: 'count',
      viz: 'series',
      spansOpen: false,
      spanId: undefined,
      kinds: [],
    });
    for (const key of ['measure', 'viz', 'spans', 'span', 'kind']) expect(next.searchParams.has(key)).toBe(false);
  });

  it('viz, measure, spans and span round trip', () => {
    const f = parseTraceFilters(url('?tab=analyze&viz=heatmap&measure=p95&spans=1&span=abc&kind=SERVER&kind=CLIENT'));
    expect(f).toMatchObject({
      tab: 'analyze',
      viz: 'heatmap',
      measure: 'p95',
      spansOpen: true,
      spanId: 'abc',
      kinds: ['SERVER', 'CLIENT'],
    });
    const next = writeTraceFilters(url('?tab=analyze'), {
      viz: 'heatmap',
      measure: 'p95',
      spansOpen: true,
      spanId: 'abc',
      kinds: ['SERVER', 'CLIENT'],
    });
    expect(next.searchParams.get('viz')).toBe('heatmap');
    expect(next.searchParams.get('measure')).toBe('p95');
    expect(next.searchParams.get('spans')).toBe('1');
    expect(next.searchParams.get('span')).toBe('abc');
    expect(next.searchParams.getAll('kind')).toEqual(['SERVER', 'CLIENT']);
  });

  it('invalid measure, viz and spans values fall back to defaults', () => {
    const f = parseTraceFilters(url('?measure=bogus&viz=pie&spans=yes'));
    expect(f.measure).toBe('count');
    expect(f.viz).toBe('series');
    expect(f.spansOpen).toBe(false);
  });

  it('toSpanQuery maps services, operation, kinds, status, attr and durations', () => {
    const f = parseTraceFilters(
      url('?service=a&service=b,c&operation=GET%20%2Fx&kind=SERVER&status=ok&attr=http.method%3AGET&minDuration=5&maxDuration=9')
    );
    expect(toSpanQuery(f, range, 'p1')).toEqual({
      projectId: 'p1',
      from: range.from.toISOString(),
      to: range.to.toISOString(),
      service: ['a', 'b,c'],
      operation: 'GET /x',
      kind: ['SERVER'],
      status: ['OK', 'UNSET'],
      attr: 'http.method:GET',
      minDurationMs: 5,
      maxDurationMs: 9,
    });
  });

  it('toSpanQuery maps errors to ERROR and omits empty filters', () => {
    expect(toSpanQuery(parseTraceFilters(url('?status=errors')), range, 'p1').status).toEqual(['ERROR']);
    const bare = toSpanQuery(parseTraceFilters(url('')), range, 'p1');
    expect(Object.keys(bare).sort()).toEqual(['from', 'projectId', 'to']);
  });

  it('toAggregateQuery orders by the measure and limits by view', () => {
    const f = parseTraceFilters(url('?tab=analyze&measure=p95&gb=service&gb=attr:http.route'));
    const series = toAggregateQuery(f, range, 'p1', true);
    expect(series.orderBy).toBe('p95Ms');
    expect(series.limit).toBe(8);
    expect(series.series).toBe(true);
    expect(series.groupBy).toEqual(['service', 'attr:http.route']);
    const table = toAggregateQuery(f, range, 'p1', false);
    expect(table.limit).toBe(20);
    expect(table.series).toBeUndefined();
  });

  it('toAggregateQuery drops group by values the model does not know', () => {
    const f = parseTraceFilters(url('?gb=bogus&gb=kind'));
    expect(toAggregateQuery(f, range, 'p1', false).groupBy).toEqual(['kind']);
    expect(toAggregateQuery(parseTraceFilters(url('')), range, 'p1', false).groupBy).toBeUndefined();
  });

  it('toHeatmapQuery carries the span filters only', () => {
    const q = toHeatmapQuery(parseTraceFilters(url('?service=a&gb=service&measure=p95')), range, 'p1');
    expect(q).toEqual({ projectId: 'p1', from: range.from.toISOString(), to: range.to.toISOString(), service: ['a'] });
  });

  it('toSpanListQuery pages by 50 and carries the sort', () => {
    const f = parseTraceFilters(url('?sortBy=duration'));
    const q = toSpanListQuery(f, range, 'p1', 3);
    expect(q).toMatchObject({ limit: 50, offset: 100, sortBy: 'duration', sortOrder: 'desc' });
    expect(toSpanListQuery(f, range, 'p1', 0).offset).toBe(0);
  });

  it('rememberTraceListState keeps gb and drops span', () => {
    rememberTraceListState(url('/analyze?gb=service&span=abc&peek=t1'));
    expect(readTraceListState()).toBe('/dashboard/traces/analyze?gb=service');
  });
});

describe('spanStatus (Analyze exact status)', () => {
  const u = (q: string) => new URL(`http://localhost/dashboard/traces${q}`);
  const r = { from: new Date('2026-12-15T10:00:00.000Z'), to: new Date('2026-12-15T11:00:00.000Z') };

  it('round trips repeated values and drops unknown ones', () => {
    const f = parseTraceFilters(u('?tab=analyze&spanStatus=OK&spanStatus=UNSET&spanStatus=bogus&spanStatus=OK'));
    expect(f.spanStatuses).toEqual(['OK', 'UNSET']);
    const back = writeTraceFilters(u('?tab=analyze'), { spanStatuses: ['ERROR', 'UNSET'] });
    expect(back.searchParams.getAll('spanStatus')).toEqual(['ERROR', 'UNSET']);
    expect(writeTraceFilters(back, { spanStatuses: [] }).searchParams.has('spanStatus')).toBe(false);
  });

  it('replaces the coarse status in the span queries, exactly', () => {
    const f = parseTraceFilters(u('?status=ok&spanStatus=UNSET'));
    expect(toSpanQuery(f, r, 'p1').status).toEqual(['UNSET']);
    expect(toSpanQuery(parseTraceFilters(u('?spanStatus=OK')), r, 'p1').status).toEqual(['OK']);
  });

  it('does not touch the trace list query', () => {
    const f = parseTraceFilters(u('?spanStatus=ERROR'));
    expect(toListQuery(f, r, 'p1').error).toBeUndefined();
  });
});

describe('touches service', () => {
  it('round trips through the URL, the list query and a chip', () => {
    const at = writeTraceFilters(url(''), { touches: ['db', 'a,b'] });
    expect(at.searchParams.getAll('touches')).toEqual(['db', 'a,b']);
    const filters = parseTraceFilters(at);
    expect(filters.touches).toEqual(['db', 'a,b']);
    expect(toListQuery(filters, { from: new Date(0), to: new Date(1) }, 'p1').touches).toEqual(['db', 'a,b']);
    expect(activeFilterChips(filters).map((c) => c.label)).toEqual(['Touches service: db', 'Touches service: a,b']);
    expect(writeTraceFilters(at, { touches: [] }).searchParams.has('touches')).toBe(false);
  });
});
