/**
 * Sources of rules: git repositories and SigmaHQ, and what their
 * synchronizations change. The shapes are those of
 * `@logtide/shared/types/sigma-sources`, which arrives with the API.
 */
import { getApiUrl } from '$lib/config';
import { getAuthToken } from '$lib/utils/auth';
import { apiErrorWithCode } from '$lib/utils/capability-error';

export type SourceUpdateMode = 'auto' | 'review';
export type SourceRuleState = 'draft' | 'test' | 'production' | 'off';

export interface SourceStatus {
  updateMode: SourceUpdateMode;
  initialState: SourceRuleState;
  lastCheckedAt: string | null;
  lastSuccessAt: string | null;
  nextCheckAt: string | null;
  syncing: boolean;
  problem: { code: string; message: string } | null;
  failingSince: string | null;
  waitingRunId: string | null;
  rules: { total: number; running: number; removed: number };
}

export interface SigmaRepository extends SourceStatus {
  id: string;
  name: string;
  url: string;
  branch: string | null;
  folder: string;
  projectId: string | null;
  enabled: boolean;
  credentials: { username: string | null; readable: boolean } | null;
  currentCommit: string | null;
  pinnedCommit: string | null;
}

export interface SigmaHQSource extends SourceStatus {
  currentRelease: string | null;
  pinnedRelease: string | null;
  releases: Array<{ tag: string; publishedAt: string | null }>;
}

export type SyncRunState = 'applied' | 'waiting' | 'dismissed' | 'replaced';
export type SyncChangeKind = 'added' | 'changed' | 'moved' | 'removed' | 'invalid';

export interface SyncRun {
  id: string;
  repositoryId: string | null;
  commitHash: string | null;
  state: SyncRunState;
  applying: boolean;
  success: boolean;
  added: number;
  changed: number;
  removed: number;
  invalid: number;
  startedAt: string;
}

export interface SyncChange {
  id: string;
  kind: SyncChangeKind;
  path: string;
  previousPath: string | null;
  title: string | null;
  ruleId: string | null;
  message: string | null;
}

export interface SyncChangeDetail extends SyncChange {
  beforeYaml: string | null;
  afterYaml: string | null;
}

export interface RepositoryInput {
  name: string;
  url: string;
  branch: string | null;
  folder: string;
  projectId: string | null;
  updateMode: SourceUpdateMode;
  initialState: SourceRuleState;
  /** Left out keeps the saved token, null takes it away. */
  token?: string | null;
  username?: string | null;
}

async function request<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
  const token = getAuthToken();
  const response = await fetch(`${getApiUrl()}/api/v1/sigma${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    // Never the request body: it may hold a token.
    const data = await response.json().catch(() => ({}));
    throw apiErrorWithCode(data, data.error || data.message || `HTTP ${response.status}`, response.status);
  }
  return response.json();
}

const q = (params: Record<string, string | number | undefined>) =>
  new URLSearchParams(
    Object.entries(params)
      .filter(([, v]) => v !== undefined && v !== '')
      .map(([k, v]) => [k, String(v)]),
  ).toString();

export const sourcesAPI = {
  repositories: (organizationId: string) =>
    request<{ repositories: SigmaRepository[]; encryptionAvailable: boolean }>(`/repositories?${q({ organizationId })}`),

  addRepository: (organizationId: string, input: RepositoryInput) =>
    request<{ repository: SigmaRepository }>('/repositories', 'POST', { organizationId, ...input }),

  updateRepository: (id: string, organizationId: string, changes: Partial<RepositoryInput> & { enabled?: boolean }) =>
    request<{ repository: SigmaRepository }>(`/repositories/${id}`, 'PATCH', { organizationId, ...changes }),

  removeRepository: (id: string, organizationId: string, rules: 'keep' | 'delete') =>
    request<{ rules: number }>(`/repositories/${id}?${q({ organizationId, rules })}`, 'DELETE'),

  syncRepository: (id: string, organizationId: string) =>
    request<{ repository: SigmaRepository }>(`/repositories/${id}/sync`, 'POST', { organizationId }),

  sigmahq: (organizationId: string) => request<{ sigmahq: SigmaHQSource }>(`/sigmahq?${q({ organizationId })}`),

  updateSigmaHQ: (
    organizationId: string,
    changes: { updateMode?: SourceUpdateMode; initialState?: SourceRuleState; pinnedRelease?: string | null },
  ) => request<{ sigmahq: SigmaHQSource }>('/sigmahq', 'PATCH', { organizationId, ...changes }),

  syncSigmaHQ: (organizationId: string) =>
    request<{ sigmahq: SigmaHQSource }>('/sigmahq/sync', 'POST', { organizationId }),

  runs: (organizationId: string, source: string) =>
    request<{ runs: SyncRun[] }>(`/sync/runs?${q({ organizationId, source })}`),

  changes: (runId: string, query: { organizationId: string; kind?: SyncChangeKind; limit: number; offset: number }) =>
    request<{ changes: SyncChange[]; total: number }>(`/sync/runs/${runId}/changes?${q(query)}`),

  change: (runId: string, changeId: string, organizationId: string) =>
    request<{ change: SyncChangeDetail }>(`/sync/runs/${runId}/changes/${changeId}?${q({ organizationId })}`),

  decide: (runId: string, organizationId: string, decision: 'accept' | 'dismiss') =>
    request<{ success: boolean }>(`/sync/runs/${runId}/${decision}`, 'POST', { organizationId }),
};
