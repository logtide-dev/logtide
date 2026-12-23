/**
 * GitHub, with a fine-grained personal access token that has the repository
 * permission "Issues: read and write" (Metadata: read comes with it).
 * https://docs.github.com/en/rest/issues/issues
 */
import { TrackerError, type Credentials, type DestinationOption, type IssueRef, type IssueTracker } from '../types.js';
import { asTrackerError, cleanDetail, NotSentError, retryAfterMs, trackerRequest, type TrackerResponse } from './http.js';

type GitHubCredentials = Extract<Credentials, { provider: 'github' }>;

const HOSTS = ['api.github.com'] as const;
const API = 'https://api.github.com';
const FINE_GRAINED_PREFIX = 'github_pat_';
// Enterprise managed users have an underscore before the short code of the company.
const OWNER = '[A-Za-z0-9](?:[A-Za-z0-9_-]{0,63})';
const REPO = '(?!\\.{1,2}(?:/|$))[A-Za-z0-9._-]{1,100}';
const REPO_ID = new RegExp(`^${OWNER}/${REPO}$`);
const ISSUE_PATH = new RegExp(`^/(${OWNER}/${REPO})/issues/([1-9][0-9]{0,9})/?$`);

const NEEDS_ISSUES =
  'The token cannot use Issues here. Give it the repository permission "Issues: Read and write" on the repositories you want to use. Organization repositories may also need the organization to approve the token.';

interface Repo {
  full_name: string;
  private: boolean;
  has_issues?: boolean;
  archived?: boolean;
}

const LIMITED = 'GitHub is limiting requests, try again later';

function call(c: GitHubCredentials, path: string, body?: unknown, signal?: AbortSignal): Promise<TrackerResponse> {
  return trackerRequest(HOSTS, `${API}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: `Bearer ${c.token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    },
    body,
    signal,
  });
}

function messageOf(res: TrackerResponse, c: GitHubCredentials): string {
  return cleanDetail((res.data as { message?: unknown } | undefined)?.message, [c.token]);
}

/**
 * How long to wait, or undefined when this is not a rate limit. The secondary
 * limit is a 403 like a missing permission, told apart by its header or text.
 */
function limitedFor(res: TrackerResponse): number | undefined {
  const exhausted = res.headers.get('x-ratelimit-remaining') === '0';
  const message = String((res.data as { message?: unknown } | undefined)?.message ?? '');
  const limited =
    res.status === 429 ||
    (res.status === 403 && (res.headers.has('retry-after') || exhausted || /rate limit/i.test(message)));
  if (!limited) return undefined;
  const reset = Number(res.headers.get('x-ratelimit-reset'));
  return retryAfterMs(res.headers, exhausted && reset ? reset * 1000 - Date.now() : undefined);
}

/** Why a read did not give 200. */
function readError(res: TrackerResponse): TrackerError {
  if (res.status === 401) return new TrackerError('unauthorized', 'GitHub rejected the token');
  const wait = limitedFor(res);
  if (wait !== undefined) return new TrackerError('rate_limited', LIMITED, wait);
  if (res.status === 403) return new TrackerError('missing_permission', NEEDS_ISSUES);
  return new TrackerError('unreachable', `GitHub answered ${res.status}`);
}

async function repositories(c: GitHubCredentials): Promise<Repo[]> {
  const repos: Repo[] = [];
  for (let page = 1; page <= 5; page++) {
    const res = await call(c, `/user/repos?per_page=100&sort=pushed&page=${page}`);
    if (res.status !== 200 || !Array.isArray(res.data)) throw readError(res);
    repos.push(...(res.data as Repo[]).filter((r) => typeof r?.full_name === 'string'));
    if (res.data.length < 100) break;
  }
  return repos;
}

/** How many repositories a new token is tried on before it is refused. */
const MAX_PROBES = 10;

/**
 * Whether the token may create issues there, asked by sending one with nothing
 * in it: GitHub refuses a token that may only read, and creates nothing from a
 * request without a title.
 */
async function mayCreate(c: GitHubCredentials, repo: string): Promise<boolean> {
  const res = await call(c, `/repos/${repo}/issues`, {});
  if (res.status === 401 || res.status >= 500 || limitedFor(res) !== undefined) throw readError(res);
  return res.status !== 403 && res.status !== 404 && res.status !== 410;
}

const toOption = (r: Repo): DestinationOption => ({ id: r.full_name, name: r.full_name, isPublic: !r.private });

function parseUrl(url: string): IssueRef | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.host !== 'github.com' || parsed.username) return null;
  const match = ISSUE_PATH.exec(parsed.pathname);
  if (!match) return null;
  const [, repo, number] = match;
  return { key: `#${number}`, url: `https://github.com/${repo}/issues/${number}`, scope: repo };
}

export const githubTracker: IssueTracker<GitHubCredentials> = {
  async verify(c) {
    if (!c.token.startsWith(FINE_GRAINED_PREFIX)) {
      return {
        ok: false,
        reason: 'missing_permission',
        detail: `Use a fine-grained personal access token (it starts with ${FINE_GRAINED_PREFIX}).`,
      };
    }
    try {
      const user = await call(c, '/user');
      const login = (user.data as { login?: unknown } | undefined)?.login;
      if (user.status !== 200 || typeof login !== 'string') throw readError(user);

      const repos = await repositories(c);
      const withIssues = repos.filter((r) => r.has_issues !== false && !r.archived);
      // The private ones first: those are certainly among the ones the token was given.
      const usable = withIssues.filter((r) => REPO_ID.test(r.full_name));
      const probes = [...usable.filter((r) => r.private), ...usable.filter((r) => !r.private)].slice(0, MAX_PROBES);
      if (probes.length === 0) {
        return { ok: false, reason: 'missing_permission', detail: 'The token has access to no repository with issues enabled.' };
      }
      let allowed = false;
      for (const repo of probes) {
        allowed = await mayCreate(c, repo.full_name);
        if (allowed) break;
      }
      // Public repositories are listed whether or not the token was given them: with more than
      // were tried, the one it may write to can be further on. Setting a destination asks again.
      const unknown = probes.every((r) => !r.private) && usable.length > probes.length;
      if (!allowed && !unknown) throw new TrackerError('missing_permission', NEEDS_ISSUES);
      return { ok: true, account: login };
    } catch (error) {
      const failed = asTrackerError(error);
      const reason = failed.kind === 'rate_limited' ? 'unreachable' : failed.kind;
      return { ok: false, reason, detail: failed.message };
    }
  },

  async listDestinations(c, search) {
    try {
      const wanted = search.trim().toLowerCase();
      return (await repositories(c))
        .filter((r) => r.has_issues !== false && !r.archived && r.full_name.toLowerCase().includes(wanted))
        .slice(0, 50)
        .map(toOption);
    } catch (error) {
      throw asTrackerError(error);
    }
  },

  async getDestination(c, id) {
    if (!REPO_ID.test(id)) return null;
    try {
      const res = await call(c, `/repos/${id}`);
      if (res.status === 404) return null;
      const repo = res.data as Repo | undefined;
      if (res.status !== 200 || typeof repo?.full_name !== 'string') throw readError(res);
      return toOption(repo);
    } catch (error) {
      throw asTrackerError(error);
    }
  },

  async canCreate(c, id) {
    if (!REPO_ID.test(id)) return false;
    try {
      return await mayCreate(c, id);
    } catch (error) {
      throw asTrackerError(error);
    }
  },

  async createIssue(c, destination, issue, options) {
    if (!REPO_ID.test(destination.id)) return { ok: false, kind: 'rejected', detail: 'Not a repository name' };
    let res: TrackerResponse;
    try {
      res = await call(
        c,
        `/repos/${destination.id}/issues`,
        { title: issue.title, body: issue.body, ...(issue.labels.length > 0 ? { labels: issue.labels } : {}) },
        options?.signal
      );
    } catch (error) {
      return error instanceof NotSentError
        ? { ok: false, kind: 'rejected', detail: error.message }
        : { ok: false, kind: 'unknown', detail: 'GitHub did not answer' };
    }

    const wait = limitedFor(res);
    if (wait !== undefined) return { ok: false, kind: 'rejected', detail: LIMITED, retryAfterMs: wait };

    if (res.status >= 300 && res.status < 500) {
      const hint: Record<number, string> = {
        301: 'The repository was renamed or moved, set the destination again',
        307: 'The repository was renamed or moved, set the destination again',
        401: 'GitHub rejected the token',
        403: NEEDS_ISSUES,
        404: 'Repository not found, or the token cannot see it',
        410: 'Issues are disabled in this repository',
      };
      const detail = hint[res.status] ?? `GitHub refused the issue: ${messageOf(res, c)}`;
      return { ok: false, kind: 'rejected', detail, unauthorized: res.status === 401 };
    }

    const created = res.data as { number?: unknown; html_url?: unknown } | undefined;
    const ref = res.status === 201 && typeof created?.html_url === 'string' ? parseUrl(created.html_url) : null;
    if (!ref || ref.key !== `#${created?.number}`) {
      return { ok: false, kind: 'unknown', detail: `GitHub answered ${res.status} without a usable issue` };
    }
    return { ok: true, ref };
  },

  async getIssue(c, ref) {
    const number = /^#([1-9][0-9]*)$/.exec(ref.key)?.[1];
    if (!number || !REPO_ID.test(ref.scope)) return null;
    try {
      const res = await call(c, `/repos/${ref.scope}/issues/${number}`);
      if (res.status === 404 || res.status === 410 || res.status === 301) return null;
      const issue = res.data as { state?: unknown; title?: unknown; pull_request?: unknown } | undefined;
      if (res.status !== 200 || typeof issue?.title !== 'string') throw readError(res);
      if (issue.pull_request) return null;
      return { state: issue.state === 'closed' ? 'closed' : 'open', title: issue.title };
    } catch (error) {
      throw asTrackerError(error);
    }
  },

  parseUrl,
};
