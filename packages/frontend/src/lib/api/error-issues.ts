import type { ErrorGroupIssue } from '@logtide/shared';
import { getApiUrl } from '$lib/config';
import { getAuthToken } from '$lib/utils/auth';
import { apiErrorWithCode } from '$lib/utils/capability-error';
import type { TrackerProvider } from './integrations';

export interface IssueDraft {
  destination: {
    integrationId: string;
    integrationName: string;
    provider: TrackerProvider;
    destinationId: string;
    name: string;
    issueTypeId: string | null;
    issueTypeName: string | null;
    labels: string[];
    isPublic: boolean | null;
    needsReconnect: boolean;
  } | null;
  title: string;
  body: string;
}

export interface CreateIssueInput {
  title: string;
  body: string;
  integrationId: string;
  destinationId: string;
  labels: string[];
  issueTypeId: string | null;
  isPublic: boolean | null;
  /** The unclear attempt being tried again. */
  attempt?: string;
}

export type CreateIssueResult =
  | { kind: 'created'; issue: ErrorGroupIssue }
  | { kind: 'unknown'; issue: ErrorGroupIssue; error: string }
  /** Created, but LogTide could not save it: the key and link are only here. */
  | { kind: 'unsaved'; issue: ErrorGroupIssue; error: string }
  /** 409: something changed since the draft was shown. */
  | { kind: 'conflict'; error: string; issue?: ErrorGroupIssue; destinationChanged?: boolean }
  | { kind: 'rejected'; error: string };

async function send(groupId: string, suffix: string, organizationId: string, init: { method?: string; body?: object } = {}) {
  const query = init.body ? '' : `?organizationId=${organizationId}`;
  return fetch(`${getApiUrl()}/api/v1/error-groups/${groupId}/${suffix}${query}`, {
    method: init.method ?? 'GET',
    headers: {
      Authorization: `Bearer ${getAuthToken()}`,
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: init.body ? JSON.stringify({ organizationId, ...init.body }) : undefined,
  });
}

async function failure(response: Response, what: string): Promise<Error> {
  const error = await response.json().catch(() => ({}));
  return apiErrorWithCode(error, `Failed to ${what} (HTTP ${response.status})`, response.status);
}

export async function getErrorGroupIssue(groupId: string, organizationId: string): Promise<ErrorGroupIssue | null> {
  const response = await send(groupId, 'issue', organizationId);
  if (!response.ok) throw await failure(response, 'load the issue');
  return (await response.json()).issue;
}

export async function getIssueDraft(groupId: string, organizationId: string): Promise<IssueDraft> {
  const response = await send(groupId, 'issue-draft', organizationId);
  if (!response.ok) throw await failure(response, 'prepare the issue');
  return response.json();
}

/**
 * Sent once: the caller never repeats it by itself. It throws when it is not
 * known whether the issue was created.
 */
export async function createErrorGroupIssue(
  groupId: string,
  organizationId: string,
  input: CreateIssueInput
): Promise<CreateIssueResult> {
  const response = await send(groupId, 'issue', organizationId, { method: 'POST', body: input });
  const body = await response.json().catch(() => ({}));
  if (response.status === 201) return { kind: 'created', issue: body.issue };
  if (response.status === 202) {
    return { kind: body.issue?.key ? 'unsaved' : 'unknown', issue: body.issue, error: body.error };
  }
  if (response.status === 409) {
    return { kind: 'conflict', error: body.error, issue: body.issue, destinationChanged: body.destinationChanged };
  }
  // Refused before anything was sent to the tracker.
  if ([400, 403, 404, 422, 429].includes(response.status)) {
    return { kind: 'rejected', error: body.error ?? `Failed to create the issue (HTTP ${response.status})` };
  }
  throw apiErrorWithCode(body, `Failed to create the issue (HTTP ${response.status})`, response.status);
}

export async function linkErrorGroupIssue(
  groupId: string,
  organizationId: string,
  url: string
): Promise<ErrorGroupIssue> {
  const response = await send(groupId, 'issue', organizationId, { method: 'POST', body: { url } });
  if (!response.ok) throw await failure(response, 'link the issue');
  return (await response.json()).issue;
}

export async function unlinkErrorGroupIssue(groupId: string, organizationId: string): Promise<void> {
  const response = await send(groupId, 'issue', organizationId, { method: 'DELETE' });
  if (!response.ok) throw await failure(response, 'unlink the issue');
}
