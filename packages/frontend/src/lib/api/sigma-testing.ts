/**
 * Trying a rule before trusting it: preview of an unsaved rule, sample logs,
 * what it did in test, earlier versions. The preview of a saved rule is
 * `sigmaAPI.previewRule`.
 */
import type {
  PreviewRange,
  SigmaRuleDetail,
  SigmaRulePreviewResult,
  SigmaRuleSample,
  SigmaRuleSampleCounts,
  SigmaRuleTestSummary,
  SigmaRuleVersion,
  SigmaRuleVersionDetail,
} from '@logtide/shared';
import { getApiUrl } from '$lib/config';
import { getAuthToken } from '$lib/utils/auth';
import { SigmaApiError } from './sigma';

/** A pasted log: plain text or JSON, as text or already parsed. */
export type PastedLog = string | Record<string, unknown>;

export interface SampleTryOutcome {
  /** Null when the rule could not be evaluated on the log. */
  matched: boolean | null;
  error: string | null;
  matchedFields: Record<string, unknown> | null;
  excepted: boolean;
}

export type NewSample = { name?: string; shouldMatch: boolean; projectId?: string } & (
  | { log: PastedLog; logId?: never }
  | { logId: string; log?: never }
);

async function request<T>(
  method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
  path: string,
  { organizationId, body }: { organizationId: string; body?: Record<string, unknown> },
): Promise<T> {
  // Reads and deletes name the organization in the query, writes in the body.
  const inQuery = method === 'GET' || method === 'DELETE';
  const query = inQuery ? `?${new URLSearchParams({ organizationId })}` : '';
  const token = getAuthToken();
  const response = await fetch(`${getApiUrl()}/api/v1/sigma/${path}${query}`, {
    method,
    headers: {
      ...(inQuery ? {} : { 'Content-Type': 'application/json' }),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    ...(inQuery ? {} : { body: JSON.stringify({ organizationId, ...body }) }),
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    let message: string = data?.error || data?.message || `HTTP ${response.status}`;
    // Why a rule text is refused.
    if (Array.isArray(data?.errors) && data.errors.length > 0) message += `: ${data.errors.join(', ')}`;
    throw new SigmaApiError(message, response.status);
  }
  return (response.status === 204 ? undefined : await response.json()) as T;
}

export const sigmaTestingAPI = {
  previewUnsaved: (organizationId: string, body: { yaml: string; range: PreviewRange; projectId?: string }) =>
    request<SigmaRulePreviewResult>('POST', 'preview', { organizationId, body }),

  trySamples: (organizationId: string, yaml: string, samples: { log: PastedLog }[]) =>
    request<{ results: SampleTryOutcome[] }>('POST', 'samples/try', { organizationId, body: { yaml, samples } }),

  listSamples: (ruleId: string, organizationId: string) =>
    request<{ samples: SigmaRuleSample[]; max: number }>('GET', `rules/${ruleId}/samples`, { organizationId }),

  addSample: (ruleId: string, organizationId: string, sample: NewSample) =>
    request<{ sample: SigmaRuleSample }>('POST', `rules/${ruleId}/samples`, { organizationId, body: sample }),

  /** With `yaml`, the samples are tried on that text and nothing is stored. */
  runSamples: (ruleId: string, organizationId: string, yaml?: string) =>
    request<{ samples: SigmaRuleSample[] }>('POST', `rules/${ruleId}/samples/run`, {
      organizationId,
      body: yaml === undefined ? {} : { yaml },
    }),

  updateSample: (
    ruleId: string,
    sampleId: string,
    organizationId: string,
    patch: { name?: string | null; shouldMatch?: boolean },
  ) =>
    request<{ sample: SigmaRuleSample }>('PATCH', `rules/${ruleId}/samples/${sampleId}`, {
      organizationId,
      body: patch,
    }),

  deleteSample: (ruleId: string, sampleId: string, organizationId: string) =>
    request<void>('DELETE', `rules/${ruleId}/samples/${sampleId}`, { organizationId }),

  testSummary: (ruleId: string, organizationId: string) =>
    request<{ summary: SigmaRuleTestSummary }>('GET', `rules/${ruleId}/test-summary`, { organizationId }),

  /** 200 rules at most. */
  testSummaries: (organizationId: string, ids: string[]) =>
    request<{ summaries: SigmaRuleTestSummary[] }>('POST', 'rules/test-summary', { organizationId, body: { ids } }),

  listVersions: (ruleId: string, organizationId: string) =>
    request<{ versions: SigmaRuleVersion[] }>('GET', `rules/${ruleId}/versions`, { organizationId }),

  getVersion: (ruleId: string, version: number, organizationId: string) =>
    request<{ version: SigmaRuleVersionDetail }>('GET', `rules/${ruleId}/versions/${version}`, { organizationId }),

  restoreVersion: (ruleId: string, version: number, organizationId: string) =>
    request<{ rule: SigmaRuleDetail; samples: SigmaRuleSampleCounts }>(
      'POST',
      `rules/${ruleId}/versions/${version}/restore`,
      { organizationId },
    ),
};
