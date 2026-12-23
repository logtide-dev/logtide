/** Log source mappings, field names, "can it match", tuning and sync results of detection rules. */
import { getApiUrl } from '$lib/config';
import { getAuthToken } from '$lib/utils/auth';
import type {
  ProxySuggestion,
  SigmaExceptionListItem,
  SigmaLevel,
  SigmaRuleDetail,
  SigmaRuleListQuery,
  SigmaRuleMatching,
  UpdateExceptionInput,
} from '@logtide/shared';
import { SigmaApiError } from './sigma';

export interface LogsourceTarget {
  product?: string | null;
  category?: string | null;
  service?: string | null;
}

export interface LogsourceMapping extends LogsourceTarget {
  id: string;
  projectId: string | null;
  servicePattern: string;
  quietUntil: string | null;
  createdAt: string;
}

export interface MappingSuggestion {
  service: string;
  kind: string;
  reason: 'service_name' | 'fields';
  targets: LogsourceTarget[];
}

export interface MappingImpact {
  rulesWoken: number;
  sampleLogs: number;
  detections: number;
  byRule: Array<{ ruleId: string; title: string; level: string; count: number }>;
  services: string[];
  truncated: boolean;
  notEvaluated?: number;
  evaluationError?: string | null;
}

export interface FieldAlias {
  id: string;
  projectId: string | null;
  servicePattern: string | null;
  field: string;
  aliases: string[];
  quietUntil: string | null;
}

export interface BuiltInAlias {
  source: string;
  field: string;
  aliases: string[];
}

export interface RuleOverrideInput {
  level: SigmaLevel | null;
  projectIds: string[] | null;
  notes: string | null;
  emailRecipients: string[] | null;
  channelIds: string[] | null;
}

export interface SyncRun {
  id: string;
  projectId: string | null;
  commitHash: string | null;
  success: boolean;
  imported: number;
  failed: number;
  skipped: number;
  unsupported: number;
  startedAt: string;
  finishedAt: string;
}

export type SyncEntryStatus = 'error' | 'warning' | 'unsupported';

export interface SyncEntry {
  status: SyncEntryStatus;
  rule: string;
  title: string | null;
  sigmaRuleId: string | null;
  message: string;
}

type Query = Record<string, string | number | null | undefined>;

function withQuery(path: string, query: Query): string {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== undefined && value !== null && value !== '') params.set(key, String(value));
  }
  return `${path}?${params.toString()}`;
}

async function send(path: string, method = 'GET', body?: unknown, base = '/api/v1/sigma'): Promise<Response> {
  const token = getAuthToken();
  const response = await fetch(`${getApiUrl()}${base}${path}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new SigmaApiError(data.error || data.message || `HTTP ${response.status}`, response.status, data.code);
  }
  return response;
}

async function json<T>(path: string, method?: string, body?: unknown): Promise<T> {
  const response = await send(path, method, body);
  return (response.status === 204 ? null : await response.json()) as T;
}

/** The filters of the list, without its page. */
function listQuery(query: SigmaRuleListQuery): string {
  const flat: Query = {};
  for (const [key, value] of Object.entries(query)) {
    if (Array.isArray(value)) flat[key] = value.join(',');
    else if (value !== undefined) flat[key] = String(value);
  }
  delete flat.page;
  delete flat.pageSize;
  return new URLSearchParams(Object.entries(flat).filter(([, v]) => v !== '') as [string, string][]).toString();
}

export const sigmaTuningAPI = {
  matchingRules: (query: SigmaRuleListQuery) => json<SigmaRuleMatching>(`/rules/matching?${listQuery(query)}`),

  rulesCsv: async (query: SigmaRuleListQuery): Promise<Blob> =>
    (await send(`/rules/export?${listQuery(query)}`)).blob(),

  listMappings: (organizationId: string) =>
    json<{ mappings: LogsourceMapping[] }>(withQuery('/logsource/mappings', { organizationId })),

  createMappings: (body: {
    organizationId: string;
    projectId?: string | null;
    servicePattern: string;
    targets: LogsourceTarget[];
    quietHours?: number;
  }) => json<{ mappings: LogsourceMapping[] }>('/logsource/mappings', 'POST', { ...body, targets: body.targets.map(cleanTarget) }),

  endQuiet: (id: string, organizationId: string) =>
    json<{ mapping: LogsourceMapping }>(`/logsource/mappings/${id}`, 'PATCH', { organizationId, quietHours: 0 }),

  deleteMapping: (id: string, organizationId: string) =>
    json<null>(withQuery(`/logsource/mappings/${id}`, { organizationId }), 'DELETE'),

  previewImpact: (body: {
    organizationId: string;
    projectId?: string | null;
    servicePattern: string;
    targets: LogsourceTarget[];
  }) => json<MappingImpact>('/logsource/preview', 'POST', { ...body, targets: body.targets.map(cleanTarget) }),

  suggestions: (organizationId: string, projectId?: string) =>
    json<{ suggestions: MappingSuggestion[]; complete: boolean }>(withQuery('/logsource/suggestions', { organizationId, projectId })),

  listAliases: (organizationId: string) =>
    json<{ builtIn: BuiltInAlias[]; aliases: FieldAlias[] }>(withQuery('/logsource/aliases', { organizationId })),

  setAlias: (body: {
    organizationId: string;
    projectId?: string | null;
    servicePattern?: string | null;
    field: string;
    aliases: string[];
    quietHours?: number;
  }) => json<{ alias: FieldAlias }>('/logsource/aliases', 'PUT', body),

  deleteAlias: (id: string, organizationId: string) =>
    json<null>(withQuery(`/logsource/aliases/${id}`, { organizationId }), 'DELETE'),

  recheckReadiness: (organizationId: string) =>
    json<{ requested: boolean }>('/readiness/recompute', 'POST', { organizationId }),

  setOverride: (ruleId: string, organizationId: string, input: RuleOverrideInput) =>
    json<{ rule: SigmaRuleDetail }>(`/rules/${ruleId}/override`, 'PUT', { organizationId, ...input }),

  /** Makes a channel of the address stored on a rule, which is never called. */
  webhookToChannel: (ruleId: string, organizationId: string, sameAddress: boolean) =>
    json<{ rule: SigmaRuleDetail; channel: { id: string; name: string }; rules: number }>(`/rules/${ruleId}/webhook-channel`, 'POST', {
      organizationId,
      sameAddress,
    }),

  resetOverride: (ruleId: string, organizationId: string) =>
    json<{ rule: SigmaRuleDetail }>(withQuery(`/rules/${ruleId}/override`, { organizationId }), 'DELETE'),

  duplicate: (ruleId: string, organizationId: string) =>
    json<{ rule: SigmaRuleDetail }>(`/rules/${ruleId}/duplicate`, 'POST', { organizationId }),

  syncRuns: (organizationId: string) => json<{ runs: SyncRun[] }>(withQuery('/sync/runs', { organizationId })),

  syncEntries: (
    runId: string,
    query: { organizationId: string; status?: SyncEntryStatus; search?: string; limit?: number; offset?: number },
  ) => json<{ entries: SyncEntry[]; total: number }>(withQuery(`/sync/runs/${runId}/entries`, query)),

  syncCsv: async (
    runId: string,
    query: { organizationId: string; status?: SyncEntryStatus; search?: string },
  ): Promise<Blob> => (await send(withQuery(`/sync/runs/${runId}/export`, query))).blob(),
};

/** Addresses that identify nobody, because many clients come through them. */
export const proxyAPI = {
  get: async (organizationId: string): Promise<{ proxyIps: string[]; suggestedProxies?: ProxySuggestion[] }> =>
    (await send(withQuery('/settings', { organizationId }), 'GET', undefined, '/api/v1/siem')).json(),

  save: async (organizationId: string, proxyIps: string[]): Promise<{ proxyIps: string[] }> =>
    (await send('/settings', 'PUT', { organizationId, proxyIps }, '/api/v1/siem')).json(),
};

/** The exceptions of every rule. Creating and deleting one stays with its rule. */
export const exceptionListAPI = {
  list: async (query: {
    organizationId: string;
    ruleId?: string;
    state?: 'active' | 'expired';
    limit: number;
    offset: number;
  }): Promise<{ exceptions: SigmaExceptionListItem[]; total: number }> =>
    (await send(withQuery('/exceptions', query), 'GET', undefined, '/api/v1/siem')).json(),

  update: async (id: string, organizationId: string, patch: UpdateExceptionInput): Promise<void> => {
    await send(`/exceptions/${id}`, 'PATCH', { organizationId, ...patch }, '/api/v1/siem');
  },
};

/** The API refuses empty or null parts of a target. */
function cleanTarget(target: LogsourceTarget): LogsourceTarget {
  return Object.fromEntries(Object.entries(target).filter(([, value]) => value)) as LogsourceTarget;
}
