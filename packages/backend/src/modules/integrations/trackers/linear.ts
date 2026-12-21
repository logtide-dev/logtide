/**
 * Linear, with a personal API key (sent as it is, no Bearer). GraphQL answers
 * errors with status 200 as often as with 4xx, so the errors array decides.
 * https://linear.app/developers/graphql
 */
import { TrackerError, type Credentials, type IssueRef, type IssueTracker, type TrackerErrorKind } from '../types.js';
import { asTrackerError, cleanDetail, NotSentError, trackerRequest, type TrackerResponse } from './http.js';

type LinearCredentials = Extract<Credentials, { provider: 'linear' }>;

const HOSTS = ['api.linear.app'] as const;
const ENDPOINT = 'https://api.linear.app/graphql';
const ISSUE_PATH = /^\/([A-Za-z0-9_-]+)\/issue\/([A-Za-z][A-Za-z0-9]{0,9})-([1-9][0-9]{0,9})(?:\/[^/]*)?\/?$/;

/** Errors that say the operation was not carried out. */
const NOT_EXECUTED = new Set([
  'authentication error',
  'forbidden',
  'ratelimited',
  'invalid input',
  'graphql validation failed',
  'graphql parse failed',
  'graphql error',
  'bad user input',
  'feature not accessible',
  'usage limit exceeded',
]);

interface Answer {
  status: number;
  data: Record<string, any> | null;
  errors: { code: string; message: string }[];
}

function read(res: TrackerResponse, c: LinearCredentials): Answer {
  const body = res.data as { data?: unknown; errors?: unknown } | undefined;
  const errors = Array.isArray(body?.errors) ? body.errors : [];
  return {
    status: res.status,
    data: body?.data && typeof body.data === 'object' ? (body.data as Record<string, any>) : null,
    errors: errors.map((e: any) => ({
      code: String(e?.extensions?.code ?? e?.extensions?.type ?? '').toLowerCase().replaceAll('_', ' '),
      message: cleanDetail(e?.extensions?.userPresentableMessage ?? e?.message, [c.apiKey]),
    })),
  };
}

async function query(c: LinearCredentials, text: string, variables: Record<string, unknown> = {}): Promise<Answer> {
  const res = await trackerRequest(HOSTS, ENDPOINT, {
    method: 'POST',
    headers: { Authorization: c.apiKey },
    body: { query: text, variables },
  });
  return read(res, c);
}

const has = (answer: Answer, code: string) => answer.errors.some((e) => e.code === code);

function failure(answer: Answer): TrackerError {
  const kinds: [boolean, TrackerErrorKind, string][] = [
    [answer.status === 401 || has(answer, 'authentication error'), 'unauthorized', 'Linear rejected the API key'],
    [answer.status === 429 || has(answer, 'ratelimited'), 'rate_limited', 'Linear is limiting requests, try again later'],
    [answer.status === 403 || has(answer, 'forbidden'), 'missing_permission', 'The API key is not allowed to do this. It needs the Read and Create issues permissions on the teams you want to use.'],
  ];
  const match = kinds.find(([applies]) => applies);
  if (match) return new TrackerError(match[1], match[2]);
  return new TrackerError('unreachable', answer.errors[0]?.message || `Linear answered ${answer.status}`);
}

/** The data of a read, or why there is none. */
async function fetchData(c: LinearCredentials, text: string, variables?: Record<string, unknown>) {
  const answer = await query(c, text, variables);
  if (answer.status !== 200 || answer.errors.length > 0 || !answer.data) throw failure(answer);
  return answer.data;
}

function parseUrl(url: string): IssueRef | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.host !== 'linear.app' || parsed.username) return null;
  const match = ISSUE_PATH.exec(parsed.pathname);
  if (!match) return null;
  const [, workspace, team, number] = match;
  const key = `${team.toUpperCase()}-${number}`;
  return { key, url: `https://linear.app/${workspace}/issue/${key}`, scope: team.toUpperCase() };
}

const teamName = (t: { key: string; name: string }) => `${t.key} (${t.name})`;

export const linearTracker: IssueTracker<LinearCredentials> = {
  async verify(c) {
    try {
      const data = await fetchData(c, 'query { viewer { name } organization { name } teams(first: 1) { nodes { id } } }');
      if (!data.teams?.nodes?.length) {
        return { ok: false, reason: 'missing_permission', detail: 'The API key can see no team.' };
      }
      return { ok: true, account: cleanDetail(`${data.organization?.name} (${data.viewer?.name})`, [c.apiKey]) };
    } catch (error) {
      const failed = asTrackerError(error);
      const reason = failed.kind === 'rate_limited' ? 'unreachable' : failed.kind;
      return { ok: false, reason, detail: failed.message };
    }
  },

  async listDestinations(c, search) {
    const wanted = search.trim();
    try {
      const data = await fetchData(c, 'query($filter: TeamFilter) { teams(first: 50, filter: $filter) { nodes { id key name } } }', {
        filter: wanted ? { or: [{ name: { containsIgnoreCase: wanted } }, { key: { containsIgnoreCase: wanted } }] } : null,
      });
      return (data.teams?.nodes ?? []).map((t: any) => ({ id: t.id, name: teamName(t), isPublic: null }));
    } catch (error) {
      throw asTrackerError(error);
    }
  },

  async getDestination(c, id) {
    try {
      const data = await fetchData(c, 'query($filter: TeamFilter) { teams(first: 1, filter: $filter) { nodes { id key name } } }', {
        filter: { id: { eq: id } },
      });
      const team = data.teams?.nodes?.[0];
      return team ? { id: team.id, name: teamName(team), isPublic: null } : null;
    } catch (error) {
      // An id that is not a UUID is refused as bad input: there is no such team.
      const failed = asTrackerError(error);
      if (failed.kind === 'unreachable' && /uuid|not found/i.test(failed.message)) return null;
      throw failed;
    }
  },

  async createIssue(c, destination, issue) {
    const labelIds: string[] = [];
    try {
      for (const label of issue.labels) {
        const data = await fetchData(
          c,
          'query($filter: IssueLabelFilter) { issueLabels(first: 50, filter: $filter) { nodes { id team { id } } } }',
          { filter: { name: { eqIgnoreCase: label } } }
        );
        const found = (data.issueLabels?.nodes ?? []).find((l: any) => !l.team || l.team.id === destination.id);
        if (!found) return { ok: false, kind: 'rejected', detail: `The label "${label}" does not exist in this Linear team` };
        labelIds.push(found.id);
      }
    } catch (error) {
      // Nothing was created yet.
      const failed = asTrackerError(error);
      return { ok: false, kind: 'rejected', detail: failed.message, unauthorized: failed.kind === 'unauthorized' };
    }

    let answer: Answer;
    try {
      answer = await query(
        c,
        'mutation($input: IssueCreateInput!) { issueCreate(input: $input) { success issue { identifier url } } }',
        {
          input: {
            teamId: destination.id,
            title: issue.title,
            description: issue.body,
            ...(labelIds.length > 0 ? { labelIds } : {}),
          },
        }
      );
    } catch (error) {
      return error instanceof NotSentError
        ? { ok: false, kind: 'rejected', detail: error.message }
        : { ok: false, kind: 'unknown', detail: 'Linear did not answer' };
    }

    const payload = answer.data?.issueCreate;
    if (!payload) {
      const refusedStatus = [400, 401, 403, 429].includes(answer.status);
      const refusedErrors = answer.errors.length > 0 && answer.errors.every((e) => NOT_EXECUTED.has(e.code));
      if (refusedStatus || refusedErrors) {
        const failed = failure(answer);
        return { ok: false, kind: 'rejected', detail: failed.message, unauthorized: failed.kind === 'unauthorized' };
      }
    }
    const ref = payload?.success && typeof payload.issue?.url === 'string' ? parseUrl(payload.issue.url) : null;
    if (answer.errors.length > 0 || !ref || ref.key !== payload.issue.identifier) {
      return { ok: false, kind: 'unknown', detail: 'Linear did not confirm the issue' };
    }
    return { ok: true, ref: { ...ref, url: payload.issue.url } };
  },

  async getIssue(c, ref) {
    try {
      const answer = await query(c, 'query($id: String!) { issue(id: $id) { title url state { type } } }', { id: ref.key });
      if (answer.errors.some((e) => /not found/i.test(e.message))) return null;
      if (answer.status !== 200 || answer.errors.length > 0 || !answer.data) throw failure(answer);
      const issue = answer.data.issue;
      // The same identifier can exist in another workspace than the one of the link.
      const found = typeof issue?.url === 'string' ? parseUrl(issue.url) : null;
      if (!found || found.url !== ref.url.replace(/(\/issue\/[^/]+)\/.*$/, '$1')) return null;
      const closed = ['completed', 'canceled', 'duplicate'].includes(issue.state?.type);
      return { state: closed ? 'closed' : 'open', title: String(issue.title) };
    } catch (error) {
      throw asTrackerError(error);
    }
  },

  parseUrl,
};
