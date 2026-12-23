/**
 * Sources of rules: git repositories and SigmaHQ, and what their
 * synchronizations change.
 */
import type {
  SigmaHQSource,
  SigmaRepository,
  SigmaRuleState,
  SigmaSyncChange,
  SigmaSyncChangeDetail,
  SigmaSyncChangeKind,
  SigmaSyncRun,
  SourceStatus,
  SourceUpdateMode,
} from '@logtide/shared';
import { getApiUrl } from '$lib/config';
import { getAuthToken } from '$lib/utils/auth';
import { apiErrorWithCode } from '$lib/utils/capability-error';

export type {
  SigmaHQSource,
  SigmaRepository,
  SigmaRuleState as SourceRuleState,
  SigmaSyncChange as SyncChange,
  SigmaSyncChangeDetail as SyncChangeDetail,
  SigmaSyncChangeKind as SyncChangeKind,
  SigmaSyncRun as SyncRun,
  SourceStatus,
  SourceUpdateMode,
};

export interface RepositoryInput {
  name: string;
  url: string;
  branch: string | null;
  folder: string;
  projectId: string | null;
  updateMode: SourceUpdateMode;
  initialState: SigmaRuleState;
  /** Left out keeps the saved token, null takes it away. */
  token?: string | null;
  username?: string | null;
  /** Only when changing a repository: the commit to stay on, null to follow the branch again. */
  pinnedCommit?: string | null;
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
    changes: { enabled?: boolean; updateMode?: SourceUpdateMode; initialState?: SigmaRuleState; pinnedRelease?: string | null },
  ) => request<{ sigmahq: SigmaHQSource }>('/sigmahq', 'PATCH', { organizationId, ...changes }),

  syncSigmaHQ: (organizationId: string) =>
    request<{ sigmahq: SigmaHQSource }>('/sigmahq/sync', 'POST', { organizationId }),

  runs: (organizationId: string, source: string) =>
    request<{ runs: SigmaSyncRun[] }>(`/sync/runs?${q({ organizationId, source })}`),

  changes: (runId: string, query: { organizationId: string; kind?: SigmaSyncChangeKind; limit: number; offset: number }) =>
    request<{ changes: SigmaSyncChange[]; total: number }>(`/sync/runs/${runId}/changes?${q(query)}`),

  change: (runId: string, changeId: string, organizationId: string) =>
    request<{ change: SigmaSyncChangeDetail }>(`/sync/runs/${runId}/changes/${changeId}?${q({ organizationId })}`),

  decide: (runId: string, organizationId: string, decision: 'accept' | 'dismiss') =>
    request<{ success: boolean }>(`/sync/runs/${runId}/${decision}`, 'POST', { organizationId }),
};
