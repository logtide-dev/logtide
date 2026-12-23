/**
 * Jira Cloud, with an email and an API token. A classic token works on the site,
 * a token with scopes only through api.atlassian.com/ex/jira/{cloudId}; which
 * one is found on save. Scopes needed: read:jira-user, read:jira-work,
 * write:jira-work.
 * https://developer.atlassian.com/cloud/jira/platform/rest/v3/
 */
import { TrackerError, type Credentials, type IssueRef, type IssueTracker } from '../types.js';
import { asTrackerError, cleanDetail, NotSentError, retryAfterMs, trackerRequest, type TrackerResponse } from './http.js';

type JiraCredentials = Extract<Credentials, { provider: 'jira' }>;

const SITE = /^[a-z0-9][a-z0-9-]{0,62}\.atlassian\.net$/;
const CLOUD_ID = /^[A-Za-z0-9-]{1,64}$/;
const PROJECT_KEY = /^[A-Z][A-Z0-9_]{0,19}$/;
const ISSUE_KEY = /^([A-Z][A-Z0-9_]{0,19})-[1-9][0-9]{0,9}$/;

const NEEDS_SCOPES =
  'Jira did not allow this. Check that the account can browse and create issues in the project and, for a token with scopes, that it has read:jira-user, read:jira-work and write:jira-work.';

/** The host of a Jira Cloud site as typed, or null if it is anything else. */
export function jiraSiteOf(input: string): string | null {
  const text = input.trim();
  try {
    const url = new URL(text.includes('://') ? text : `https://${text}`);
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    return SITE.test(url.hostname) ? url.hostname : null;
  } catch {
    return null;
  }
}

const basic = (c: JiraCredentials) => Buffer.from(`${c.email}:${c.token}`).toString('base64');

function call(c: JiraCredentials, path: string, body?: unknown, signal?: AbortSignal): Promise<TrackerResponse> {
  if (!SITE.test(c.site)) return Promise.reject(new NotSentError('Not a Jira Cloud site'));
  let base = `https://${c.site}`;
  let host = c.site;
  if (c.auth === 'gateway') {
    if (!c.cloudId || !CLOUD_ID.test(c.cloudId)) return Promise.reject(new NotSentError('The site id is missing'));
    host = 'api.atlassian.com';
    base = `https://${host}/ex/jira/${c.cloudId}`;
  }
  return trackerRequest([host], `${base}/rest/api/3${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: `Basic ${basic(c)}`, Accept: 'application/json' },
    body,
    signal,
  });
}

async function cloudIdOf(c: JiraCredentials): Promise<string | undefined> {
  if (!SITE.test(c.site)) return undefined;
  const res = await trackerRequest([c.site], `https://${c.site}/_edge/tenant_info`);
  const id = (res.data as { cloudId?: unknown } | undefined)?.cloudId;
  return res.status === 200 && typeof id === 'string' && CLOUD_ID.test(id) ? id : undefined;
}

/**
 * Jira answers 401 both for a dead token and for a missing scope, and serves
 * some reads anonymously. Only /myself tells whether the token still works.
 */
async function tokenIsDead(c: JiraCredentials): Promise<boolean> {
  try {
    return (await call(c, '/myself')).status === 401;
  } catch {
    return false;
  }
}

async function readError(c: JiraCredentials, res: TrackerResponse): Promise<TrackerError> {
  if (res.status === 401 && (await tokenIsDead(c))) {
    return new TrackerError('unauthorized', 'Jira rejected the token');
  }
  if (res.status === 401 || res.status === 403) return new TrackerError('missing_permission', NEEDS_SCOPES);
  if (res.status === 429) {
    return new TrackerError('rate_limited', 'Jira is limiting requests, try again later', retryAfterMs(res.headers));
  }
  return new TrackerError('unreachable', `Jira answered ${res.status}`);
}

function messageOf(res: TrackerResponse, c: JiraCredentials): string {
  const body = res.data as { errorMessages?: unknown; errors?: unknown } | undefined;
  const messages = [
    ...(Array.isArray(body?.errorMessages) ? body.errorMessages : []),
    ...Object.entries((body?.errors ?? {}) as Record<string, unknown>).map(([field, text]) => `${field}: ${String(text)}`),
  ];
  return cleanDetail(messages.join('; '), [c.token, basic(c)]);
}

type AdfNode = { type: string; [key: string]: unknown };

function paragraph(lines: string[]): AdfNode {
  const content: AdfNode[] = [];
  lines.forEach((line, i) => {
    if (i > 0) content.push({ type: 'hardBreak' });
    // The split keeps the addresses, at the odd positions.
    line.split(/(https?:\/\/[^\s<>"'`]+)/).forEach((part, j) => {
      if (!part) return;
      content.push(
        j % 2 === 1 ? { type: 'text', text: part, marks: [{ type: 'link', attrs: { href: part } }] } : { type: 'text', text: part }
      );
    });
  });
  return { type: 'paragraph', content };
}

/**
 * The description as Atlassian Document Format. Fenced blocks become code
 * blocks; the rest is plain text nodes, which Jira never reads as markup or as
 * a mention.
 */
export function textToAdf(body: string): { type: 'doc'; version: 1; content: AdfNode[] } {
  const content: AdfNode[] = [];
  let text: string[] = [];
  let code: string[] | null = null;
  let fence = '';
  const flushText = () => {
    if (text.length > 0) content.push(paragraph(text));
    text = [];
  };
  const flushCode = () => {
    const joined = code!.join('\n');
    content.push(joined ? { type: 'codeBlock', content: [{ type: 'text', text: joined }] } : { type: 'codeBlock' });
    code = null;
  };

  for (const line of body.split(/\r?\n/)) {
    if (code) {
      const closing = /^ {0,3}(`{3,})\s*$/.exec(line);
      if (closing && closing[1].length >= fence.length) flushCode();
      else code.push(line);
      continue;
    }
    const opening = /^ {0,3}(`{3,})[^`]*$/.exec(line);
    if (opening) {
      flushText();
      fence = opening[1];
      code = [];
    } else if (line.trim() === '') {
      flushText();
    } else {
      text.push(line);
    }
  }
  if (code) flushCode();
  flushText();
  return { type: 'doc', version: 1, content };
}

function parseUrl(url: string): IssueRef | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const site = jiraSiteOf(`${parsed.protocol}//${parsed.host}`);
  if (!site || parsed.username) return null;
  const key = /^\/browse\/([^/]+)\/?$/.exec(parsed.pathname)?.[1]?.toUpperCase();
  const match = key ? ISSUE_KEY.exec(key) : null;
  if (!match) return null;
  return { key: match[0], url: `https://${site}/browse/${match[0]}`, scope: match[1] };
}

const option = (p: { key: string; name: string }) => ({ id: p.key, name: `${p.key} (${p.name})`, isPublic: null });

export const jiraTracker: IssueTracker<JiraCredentials> = {
  async verify(c) {
    try {
      let working: JiraCredentials = { ...c, auth: 'site', cloudId: undefined };
      let me = await call(working, '/myself');
      if (me.status !== 200) {
        const cloudId = await cloudIdOf(c);
        if (cloudId) {
          const gateway: JiraCredentials = { ...c, auth: 'gateway', cloudId };
          const answer = await call(gateway, '/myself');
          if (answer.status === 200 || me.status === 404) [working, me] = [gateway, answer];
        }
      }
      if (me.status === 401) {
        return {
          ok: false,
          reason: 'unauthorized',
          detail: 'Jira rejected the email and token. For a token with scopes, include read:jira-user, read:jira-work and write:jira-work.',
        };
      }
      if (me.status !== 200) throw await readError(working, me);

      const permissions = await call(working, '/mypermissions?permissions=CREATE_ISSUES');
      if (permissions.status !== 200) throw await readError(working, permissions);
      const create = (permissions.data as any)?.permissions?.CREATE_ISSUES;
      if (create?.havePermission !== true) {
        return { ok: false, reason: 'missing_permission', detail: 'This account cannot create issues in any project.' };
      }
      // The permission above is the account's. What a token with scopes may do shows only on a
      // write: one with no fields creates nothing, and is refused for the scope before that.
      if (working.auth === 'gateway') {
        const empty = await call(working, '/issue', { fields: {} });
        if (empty.status === 401 || empty.status === 403) {
          return { ok: false, reason: 'missing_permission', detail: 'The token cannot create issues. Add the scope write:jira-work.' };
        }
        if (empty.status === 429 || empty.status >= 500) throw await readError(working, empty);
      }
      const account = cleanDetail((me.data as any)?.displayName, [c.token, basic(c)]) || c.email;
      return { ok: true, account, auth: working.auth, cloudId: working.cloudId };
    } catch (error) {
      const failed = asTrackerError(error);
      const reason = failed.kind === 'rate_limited' ? 'unreachable' : failed.kind;
      return { ok: false, reason, detail: failed.message };
    }
  },

  async listDestinations(c, search) {
    try {
      const params = new URLSearchParams({ maxResults: '50', action: 'create' });
      if (search.trim()) params.set('query', search.trim());
      const res = await call(c, `/project/search?${params}`);
      const values = (res.data as any)?.values;
      if (res.status !== 200 || !Array.isArray(values)) throw await readError(c, res);
      // Anonymous callers get an empty list, not a refusal.
      if (values.length === 0 && (await tokenIsDead(c))) throw new TrackerError('unauthorized', 'Jira rejected the token');
      return values.map(option);
    } catch (error) {
      throw asTrackerError(error);
    }
  },

  async getDestination(c, id) {
    if (!PROJECT_KEY.test(id)) return null;
    try {
      const res = await call(c, `/project/${id}`);
      if (res.status === 404 && !(await tokenIsDead(c))) return null;
      const project = res.data as { key?: unknown; name?: unknown } | undefined;
      if (res.status !== 200 || typeof project?.key !== 'string') throw await readError(c, res.status === 404 ? { ...res, status: 401 } : res);
      return option(project as { key: string; name: string });
    } catch (error) {
      throw asTrackerError(error);
    }
  },

  async listIssueTypes(c, projectKey) {
    if (!PROJECT_KEY.test(projectKey)) return [];
    try {
      const res = await call(c, `/issue/createmeta/${projectKey}/issuetypes?maxResults=100`);
      const types = (res.data as any)?.issueTypes ?? (res.data as any)?.createMetaIssueType;
      if (res.status !== 200 || !Array.isArray(types)) throw await readError(c, res);
      return types.filter((t: any) => !t.subtask).map((t: any) => ({ id: String(t.id), name: String(t.name) }));
    } catch (error) {
      throw asTrackerError(error);
    }
  },

  async canCreate(c, projectKey) {
    if (!PROJECT_KEY.test(projectKey)) return false;
    try {
      const res = await call(c, `/mypermissions?permissions=CREATE_ISSUES&projectKey=${projectKey}`);
      if (res.status !== 200) throw await readError(c, res);
      return (res.data as any)?.permissions?.CREATE_ISSUES?.havePermission === true;
    } catch (error) {
      throw asTrackerError(error);
    }
  },

  async createIssue(c, destination, issue, options) {
    if (!PROJECT_KEY.test(destination.id) || !destination.issueTypeId) {
      return { ok: false, kind: 'rejected', detail: 'Set the Jira project and issue type again' };
    }
    let res: TrackerResponse;
    try {
      const fields = {
        project: { key: destination.id },
        issuetype: { id: destination.issueTypeId },
        summary: issue.title,
        description: textToAdf(issue.body),
        ...(issue.labels.length > 0 ? { labels: issue.labels } : {}),
      };
      res = await call(c, '/issue', { fields }, options?.signal);
    } catch (error) {
      return error instanceof NotSentError
        ? { ok: false, kind: 'rejected', detail: error.message }
        : { ok: false, kind: 'unknown', detail: 'Jira did not answer' };
    }

    if (res.status >= 300 && res.status < 500) {
      const unauthorized = res.status === 401 && (await tokenIsDead(c));
      const detail = unauthorized
        ? 'Jira rejected the token'
        : res.status === 401 || res.status === 403
          ? NEEDS_SCOPES
          : res.status === 429
            ? 'Jira is limiting requests, try again later'
            : `Jira refused the issue: ${messageOf(res, c)}`;
      const wait = res.status === 429 ? retryAfterMs(res.headers) : undefined;
      return { ok: false, kind: 'rejected', detail, unauthorized, ...(wait ? { retryAfterMs: wait } : {}) };
    }

    const key = (res.data as { key?: unknown } | undefined)?.key;
    const match = res.status === 201 && typeof key === 'string' ? ISSUE_KEY.exec(key) : null;
    if (!match) return { ok: false, kind: 'unknown', detail: `Jira answered ${res.status} without a usable issue` };
    return { ok: true, ref: { key: match[0], url: `https://${c.site}/browse/${match[0]}`, scope: match[1] } };
  },

  async getIssue(c, ref) {
    if (!ISSUE_KEY.test(ref.key) || parseUrl(ref.url)?.url !== `https://${c.site}/browse/${ref.key}`) return null;
    try {
      const res = await call(c, `/issue/${ref.key}?fields=summary,status`);
      if (res.status === 404 && !(await tokenIsDead(c))) return null;
      const fields = (res.data as any)?.fields;
      if (res.status !== 200 || !fields) throw await readError(c, res.status === 404 ? { ...res, status: 401 } : res);
      return { state: fields.status?.statusCategory?.key === 'done' ? 'closed' : 'open', title: String(fields.summary ?? '') };
    } catch (error) {
      throw asTrackerError(error);
    }
  },

  parseUrl,
};
