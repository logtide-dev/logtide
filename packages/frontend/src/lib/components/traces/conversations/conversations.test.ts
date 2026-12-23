import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/svelte';

const api = vi.hoisted(() => ({ getConversations: vi.fn(), getConversationTurns: vi.fn(), getConversationFilters: vi.fn() }));
vi.mock('$lib/api/traces', () => ({ tracesAPI: api }));
const nav = vi.hoisted(() => ({ goto: vi.fn() }));
vi.mock('$app/navigation', () => nav);
vi.mock('$app/state', async () => await import('../test-page-state.svelte'));

import { page } from '$app/state';
import ConversationList from './ConversationList.svelte';
import ConversationDetail from './ConversationDetail.svelte';
import TurnPosition from './TurnPosition.svelte';
import { conversationJson } from './conversation-export';
import { conversationFromTraceUrl, conversationUrl, conversationsListUrl, rangeAround, turnPosition } from './conversation-links';

const range = { from: '2026-12-15T00:00:00.000Z', to: '2026-12-16T00:00:00.000Z' };
const counts = { turns: 3, calls: 5, inputTokens: 1200, outputTokens: 300, errors: 0, firstAt: range.from, lastAt: range.to, sampled: false };
const turn = (index: number, over = {}) => ({
  index, traceId: `t${index}`, projectId: 'p1', startedAt: range.from, durationMs: 1000 * index, service: 'api', operation: 'POST /chat', calls: 1,
  inputTokens: 10, outputTokens: 5, errors: 0, models: ['gpt-4o-mini'], tools: [], question: `question ${index}`, answer: `answer ${index}`,
  questionTruncated: false, answerTruncated: false, spanId: `s${index}`, sampled: false, ...over,
});

beforeEach(() => {
  api.getConversations.mockReset().mockResolvedValue({ conversations: [{ id: 'conv/1 "a"', preview: 'Where is it?', projectIds: ['p1'], firstProjectId: 'p1', ...counts }], total: 1 });
  api.getConversationTurns.mockReset();
  api.getConversationFilters.mockReset().mockResolvedValue({ services: ['api', 'worker'], models: ['gpt-4o'] });
  visit('?project=p1&range=24h');
  nav.goto.mockReset().mockImplementation(async (url: URL) => {
    (page as { url: URL }).url = new URL(url);
  });
});

function visit(search: string) {
  (page as { url: URL }).url = new URL(`http://x/dashboard/traces/conversations${search}`);
}

describe('conversation links', () => {
  it('keeps the scope of the list, with any id', () => {
    const here = new URL('http://x/dashboard/traces/conversations?project=p1&range=24h');
    const url = new URL(conversationUrl(here, 'a/b&c=d "e"'), 'http://x');
    expect(url.searchParams.get('id')).toBe('a/b&c=d "e"');
    expect(conversationsListUrl(url)).toBe('/dashboard/traces/conversations?project=p1&range=24h');
  });

  it('carries the projects of the row, comma-separated, and keeps a single id working', () => {
    const here = new URL('http://x/dashboard/traces/conversations?project=p9&range=24h');
    const multi = new URL(conversationUrl(here, 'c1', ['p1', 'p2']), 'http://x');
    expect(multi.searchParams.get('project')).toBe('p1,p2');
    expect(multi.searchParams.get('range')).toBe('24h');
    expect(new URL(conversationUrl(here, 'c1', ['p1']), 'http://x').searchParams.get('project')).toBe('p1');
    expect(new URL(conversationUrl(here, 'c1'), 'http://x').searchParams.get('project')).toBe('p9');
    // The breadcrumb goes back to the projects of the list, not to those of the row.
    expect(conversationsListUrl(multi)).toBe('/dashboard/traces/conversations?project=p9&range=24h');
    expect(new URL(conversationFromTraceUrl('p1', 'c1', range.from), 'http://x').searchParams.get('project')).toBe('p1');
    expect(new URL(conversationFromTraceUrl(['p1', 'p2'], 'c1', range.from), 'http://x').searchParams.get('project')).toBe('p1,p2');
  });

  it('never asks past now, and always a range that is not empty', () => {
    const now = Date.now();
    const recent = rangeAround(new Date(now).toISOString());
    expect(Date.parse(recent.to)).toBeLessThanOrEqual(now + 2000);
    expect(Date.parse(recent.to)).toBeGreaterThan(Date.parse(recent.from));
  });

  it('places a trace, also when only the last turns are listed', () => {
    expect(turnPosition('b', { total: 3, traceIds: ['a', 'b', 'c'] })).toEqual({ index: 2, total: 3, previous: 'a', next: 'c' });
    expect(turnPosition('b', { total: 1002, traceIds: ['a', 'b'] })).toEqual({ index: 1002, total: 1002, previous: 'a', next: null });
    expect(turnPosition('z', { total: 1, traceIds: ['a'] })).toBeNull();
  });
});

describe('ConversationList', () => {
  const props = () => ({ projectIds: ['p1'], range, onRefresh: vi.fn() });

  it('lists what each conversation took and links to it', async () => {
    render(ConversationList, props());
    const link = await screen.findByRole('link', { name: /Where is it\?/ });
    expect(new URL(link.getAttribute('href')!, 'http://x').searchParams.get('id')).toBe('conv/1 "a"');
    expect(screen.getByText('1,500')).toHaveAttribute('title', '1,200 in, 300 out');
    expect(api.getConversations).toHaveBeenCalledWith(expect.objectContaining({ projectId: ['p1'], sortBy: 'lastAt', sortOrder: 'desc', limit: 50, offset: 0 }));
  });

  it('reads search, filters, order and page from the address bar', async () => {
    visit('?project=p1&q=refund&service=worker&model=gpt-4o&errors=1&sort=calls&order=asc&page=3');
    api.getConversations.mockResolvedValue({ conversations: [{ id: 'c', preview: null, projectIds: ['p1'], firstProjectId: 'p1', ...counts }], total: 120 });
    render(ConversationList, props());
    await screen.findByText('No message recorded');
    expect(api.getConversations).toHaveBeenLastCalledWith(expect.objectContaining({
      q: 'refund', hasService: 'worker', model: 'gpt-4o', hasErrors: true, sortBy: 'calls', sortOrder: 'asc', offset: 100,
    }));
    expect(screen.getByRole('searchbox', { name: 'Search conversations' })).toHaveValue('refund');
    expect(screen.getByRole('combobox', { name: 'Filter by service' })).toHaveTextContent('worker');
    expect(screen.getByRole('combobox', { name: 'Filter by errors' })).toHaveTextContent('With errors');
    await fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    await waitFor(() => expect(api.getConversations).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 50 })));
    expect(page.url.searchParams.get('page')).toBe('2');
    expect(page.url.searchParams.get('service')).toBe('worker');
  });

  it('says when only the recent first messages were searched', async () => {
    visit('?q=refund');
    api.getConversations.mockResolvedValue({ conversations: [], total: 0, totalAtLeast: true, messagesSearched: 500 });
    render(ConversationList, props());
    expect(await screen.findByTestId('search-capped')).toHaveTextContent('500 most recently active conversations');
    expect(screen.getAllByText('No match in the 500 most recent conversations').length).toBeGreaterThan(0);
    expect(screen.queryByText(/At least 0/)).toBeNull();
    expect(screen.queryByText(/No conversation has/)).toBeNull();
  });

  it('says when id matches are sorted among part of them, and what the filter lists leave out', async () => {
    visit('?q=conv');
    api.getConversations.mockResolvedValue({ conversations: [], total: 700, totalAtLeast: true, idMatchesCapped: 500 });
    api.getConversationFilters.mockResolvedValue({ services: [], models: ['m'], modelsFrom: range.from });
    render(ConversationList, props());
    expect(await screen.findByTestId('ids-capped')).toHaveTextContent('sorted among the 500');
    expect(screen.getByTestId('filters-note')).toHaveTextContent('last 7 days of the range');
  });

  it('shows the last activity as a date and time', async () => {
    render(ConversationList, props());
    await screen.findByRole('link', { name: /Where is it\?/ });
    expect(screen.queryByText(/ago$/)).toBeNull();
    expect(document.querySelector('time')?.textContent).toMatch(/\d{2}:\d{2}:\d{2}/);
  });

  it('searches on Enter and goes back to the first page', async () => {
    api.getConversations.mockResolvedValue({ conversations: [{ id: 'c', preview: null, projectIds: ['p1'], firstProjectId: 'p1', ...counts }], total: 120 });
    render(ConversationList, props());
    await screen.findByText('No message recorded');
    await fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(api.getConversations).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 50 })));
    const box = screen.getByRole('searchbox', { name: 'Search conversations' });
    await fireEvent.input(box, { target: { value: ' abc ' } });
    await fireEvent.submit(box.closest('form')!);
    await waitFor(() => expect(api.getConversations).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'abc', offset: 0 })));
  });

  it('says what is needed when there are none, and why when it fails', async () => {
    api.getConversations.mockResolvedValueOnce({ conversations: [], total: 0 });
    const { unmount } = render(ConversationList, props());
    expect(await screen.findByText(/gen_ai\.conversation\.id/)).toBeInTheDocument();
    unmount();
    api.getConversations.mockRejectedValueOnce(new Error('The range is too long'));
    render(ConversationList, props());
    expect(await screen.findByText('The range is too long')).toBeInTheDocument();
  });
});

describe('ConversationList filter bar', () => {
  it('gives the search the free width, so the bar ends where the card does', () => {
    render(ConversationList, { props: { projectIds: ['p1'], range, onRefresh: vi.fn() } });
    const form = screen.getByLabelText('Search conversations').closest('form')!;
    expect(form).toHaveClass('flex-1');
    expect(form.className).not.toContain('max-w-');
    expect(screen.getByRole('combobox', { name: 'Filter by errors' })).toHaveTextContent('All conversations');
  });
});

describe('ConversationList across projects', () => {
  it('links each row with its own projects and names them', async () => {
    api.getConversations.mockResolvedValue({
      conversations: [{ id: 'c1', preview: 'Hi', projectIds: ['p1', 'p2'], firstProjectId: 'p1', ...counts }],
      total: 1,
    });
    render(ConversationList, {
      projectIds: ['p1', 'p2', 'p3'],
      projects: [{ id: 'p1', name: 'Alpha' }, { id: 'p2', name: 'Beta' }, { id: 'p3', name: 'Gamma' }],
      range,
      onRefresh: vi.fn(),
    });
    const link = await screen.findByRole('link', { name: /Hi/ });
    expect(new URL(link.getAttribute('href')!, 'http://x').searchParams.get('project')).toBe('p1,p2');
    expect(screen.getByTestId('conversation-projects')).toHaveTextContent('Alpha, Beta');
    expect(api.getConversations).toHaveBeenCalledWith(expect.objectContaining({ projectId: ['p1', 'p2', 'p3'] }));
  });
});

describe('ConversationDetail', () => {
  const props = () => ({ projectIds: ['p1'], conversationId: 'c1', range, onRefresh: vi.fn() });

  it('shows the turns in order with question, answer, tools and a way to the trace', async () => {
    api.getConversationTurns.mockResolvedValue({
      id: 'c1', total: 2, summary: { ...counts, turns: 2 }, traceIds: ['t1', 't2'],
      turns: [turn(1, { tools: [{ name: 'get_order', durationMs: 60, error: true }] }), turn(2, { answer: null, errors: 1 })],
    });
    render(ConversationDetail, props());
    const items = await screen.findAllByRole('heading', { level: 2 });
    expect(items.map((h) => h.textContent)).toEqual(['Turn 1', 'Turn 2']);
    expect(screen.getByText('question 1')).toBeInTheDocument();
    expect(within(screen.getByRole('list', { name: 'Tools used' })).getByText('get_order').closest('li')).toHaveTextContent('failed');
    expect(screen.getByText('This turn failed before an answer')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Open trace' })[0]).toHaveAttribute('href', '/dashboard/traces/t1?project=p1&span=s1');
  });

  it('renders the answer and the question as sanitized markdown', async () => {
    api.getConversationTurns.mockResolvedValue({
      id: 'c1', total: 1, summary: counts, traceIds: ['t1'],
      turns: [turn(1, { question: 'is it *really* so?', answer: 'It is **bold**, see [docs](https://example.com)\n\n- a\n- b\n\n<img src=x onerror=alert(1)>' })],
    });
    const { container } = render(ConversationDetail, props());
    await screen.findByText('bold');
    expect(container.querySelector('[data-role="assistant"] strong')?.textContent).toBe('bold');
    expect(container.querySelector('[data-role="user"] em')?.textContent).toBe('really');
    expect(container.querySelectorAll('[data-role="assistant"] li')).toHaveLength(2);
    expect(container.querySelector('[data-role="assistant"] a')).toHaveAttribute('href', 'https://example.com');
    expect(container.querySelector('img')).toBeNull();
    expect(container.textContent).not.toContain('**bold**');
  });

  it('loads more turns without repeating one', async () => {
    api.getConversationTurns
      .mockResolvedValueOnce({ id: 'c1', total: 3, summary: counts, traceIds: ['t1', 't2', 't3'], turns: [turn(1), turn(2)] })
      .mockResolvedValueOnce({ id: 'c1', total: 3, summary: counts, traceIds: ['t1', 't2', 't3'], turns: [turn(2), turn(3)] });
    render(ConversationDetail, props());
    await fireEvent.click(await screen.findByRole('button', { name: 'Show more turns (1 left)' }));
    await screen.findByText('question 3');
    expect(screen.getAllByText('question 2')).toHaveLength(1);
    expect(api.getConversationTurns).toHaveBeenLastCalledWith(expect.objectContaining({ offset: 2 }));
    expect(screen.queryByRole('button', { name: /Show more turns/ })).toBeNull();
  });
});

describe('ConversationDetail, the whole conversation', () => {
  const props = () => ({ projectIds: ['p1'], conversationId: 'c1', range, onRefresh: vi.fn() });
  const ids = ['t1', 't2', 't3'];
  const serve = () =>
    api.getConversationTurns
      .mockResolvedValueOnce({ id: 'c1', total: 3, summary: counts, traceIds: ids, turns: [turn(1)] })
      .mockResolvedValueOnce({ id: 'c1', total: 3, summary: counts, traceIds: ids, turns: [turn(2)] })
      .mockResolvedValueOnce({ id: 'c1', total: 3, summary: counts, traceIds: ids, turns: [turn(3, { answerTruncated: true, tools: [{ name: 'lookup', durationMs: 20, error: true }] })] });

  it('shows all turns at once', async () => {
    serve();
    render(ConversationDetail, props());
    await fireEvent.click(await screen.findByRole('button', { name: 'Show all turns' }));
    await screen.findByText('question 3');
    expect(screen.getByText('question 2')).toBeInTheDocument();
    expect(api.getConversationTurns).toHaveBeenCalledTimes(3);
  });

  it('copies every turn as the page shows it, loading the missing ones first', async () => {
    serve();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    vi.stubGlobal('isSecureContext', true);
    render(ConversationDetail, props());
    await screen.findByText('question 1');
    await fireEvent.pointerDown(screen.getByRole('button', { name: 'Copy or export' }), { button: 0, pointerType: 'mouse' });
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'Copy as text' }));
    await waitFor(() => expect(writeText).toHaveBeenCalledTimes(1));
    const text = writeText.mock.calls[0][0] as string;
    for (const part of ['Conversation c1', 'question 1', 'answer 2', 'question 3', 'lookup, 20ms, failed', 'Cut here, the full text is in the trace.']) {
      expect(text).toContain(part);
    }
    expect(await screen.findByText('Conversation copied')).toBeInTheDocument();
    vi.unstubAllGlobals();
  });
});

describe('conversationJson', () => {
  it('carries only the fields of the page', () => {
    const data = { id: 'c1', total: 2, summary: { ...counts, cost: null }, traceIds: ['t1', 't2'], turns: [] };
    const doc = JSON.parse(conversationJson({ data, turns: [turn(1, { cost: null }) as never], projectName: () => null, medianMs: 1000 }));
    expect(Object.keys(doc.turns[0]).sort()).toEqual([
      'answer', 'answerCut', 'cost', 'durationMs', 'errors', 'index', 'inputTokens', 'modelCalls', 'models',
      'outputTokens', 'project', 'question', 'questionCut', 'startedAt', 'tools', 'traceId',
    ]);
    expect(doc.notes).toEqual(['Holds 1 of 2 turns.']);
  });
});

describe('ConversationDetail across projects', () => {
  it('links every turn with its own project and labels the projects', async () => {
    api.getConversationTurns.mockResolvedValue({
      id: 'c1', total: 2, summary: { ...counts, turns: 2 }, traceIds: ['t1', 't2'],
      turns: [turn(1, { projectId: 'p1' }), turn(2, { projectId: 'p2' })],
    });
    render(ConversationDetail, { projectIds: ['p1', 'p2'], projects: [{ id: 'p1', name: 'Alpha' }, { id: 'p2', name: 'Beta' }], conversationId: 'c1', range, onRefresh: vi.fn() });
    const links = await screen.findAllByRole('link', { name: 'Open trace' });
    expect(links[0]).toHaveAttribute('href', '/dashboard/traces/t1?project=p1&span=s1');
    expect(links[1]).toHaveAttribute('href', '/dashboard/traces/t2?project=p2&span=s2');
    expect(screen.getAllByTestId('turn-project').map((e) => e.textContent)).toEqual(['Alpha', 'Beta']);
    expect(api.getConversationTurns).toHaveBeenCalledWith(expect.objectContaining({ projectId: ['p1', 'p2'] }));
  });

  it('keeps two turns with the same trace id in two projects apart', async () => {
    api.getConversationTurns.mockResolvedValue({
      id: 'c1', total: 2, summary: { ...counts, turns: 2 }, traceIds: ['t1', 't1'],
      turns: [turn(1, { projectId: 'p1' }), turn(2, { traceId: 't1', projectId: 'p2', question: 'other project' })],
    });
    render(ConversationDetail, { projectIds: ['p1', 'p2'], projects: [{ id: 'p1', name: 'Alpha' }, { id: 'p2', name: 'Beta' }], conversationId: 'c1', range, onRefresh: vi.fn() });
    await screen.findByText('other project');
    const links = screen.getAllByRole('link', { name: 'Open trace' });
    expect(links.map((l) => l.getAttribute('href'))).toEqual(['/dashboard/traces/t1?project=p1&span=s1', '/dashboard/traces/t1?project=p2&span=s2']);
  });

  it('shows no project label when the conversation is in one project', async () => {
    api.getConversationTurns.mockResolvedValue({ id: 'c1', total: 1, summary: counts, traceIds: ['t1'], turns: [turn(1)] });
    render(ConversationDetail, { projectIds: ['p1', 'p2'], projects: [{ id: 'p1', name: 'Alpha' }], conversationId: 'c1', range, onRefresh: vi.fn() });
    await screen.findByText('question 1');
    expect(screen.queryByTestId('turn-project')).toBeNull();
  });
});

describe('TurnPosition', () => {
  const props = { conversationId: 'c1', traceId: 't2', startTime: range.from, projectId: 'p1' };

  it('gives the place and the turns next to it', async () => {
    api.getConversationTurns.mockResolvedValue({ id: 'c1', total: 3, summary: counts, traceIds: ['t1', 't2', 't3'], turns: [] });
    render(TurnPosition, props);
    expect(await screen.findByText('Turn 2 of 3')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Next turn' })).toHaveAttribute('href', '/dashboard/traces/t3?project=p1');
    expect(api.getConversationTurns).toHaveBeenCalledWith(expect.objectContaining({ limit: 0 }));
  });

  it('still links to the conversation when the place cannot be read', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    api.getConversationTurns.mockRejectedValue(new Error('down'));
    render(TurnPosition, props);
    expect(screen.getByRole('link', { name: /View conversation/ }).getAttribute('href')).toContain('id=c1');
  });
});
