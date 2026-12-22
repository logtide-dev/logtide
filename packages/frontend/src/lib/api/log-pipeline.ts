import { getApiUrl } from '$lib/config';
import { getAuthToken } from '$lib/utils/auth';
import { apiErrorWithCode } from '$lib/utils/capability-error';

export interface PipelineStep {
  type: 'parser' | 'grok' | 'geoip';
  parser?: 'nginx' | 'apache' | 'syslog' | 'logfmt' | 'odoo' | 'json';
  pattern?: string;
  source?: string;
  field?: string;
  target?: string;
  shortCountryNames?: boolean;
  hit?: { hostField?: string; roleField?: string };
}

export interface Pipeline {
  id: string;
  organizationId: string;
  projectId: string | null;
  name: string;
  description: string | null;
  enabled: boolean;
  steps: PipelineStep[];
  createdAt: string;
  updatedAt: string;
  /** Logs the steps failed on in the last 24 hours. Only on list and get. */
  failures24h?: PipelineFailures;
}

export interface PipelineFailures {
  error: number;
  timeout: number;
  overload: number;
}

export interface PipelineList {
  pipelines: Pipeline[];
  /** Logs of the last 24 hours for which the pipeline configuration could not be read. */
  unreadableLogs24h: number;
}

export interface PipelineYaml {
  name?: string;
  description?: string;
  steps: PipelineStep[];
}

export interface PreviewRow {
  id: string;
  time: string;
  message: string;
  added: Record<string, unknown>;
  changed: Record<string, { before: unknown; after: unknown }>;
  errors: Array<{ stepIndex: number; error: string }>;
}

export interface PreviewRowsResult {
  rows: PreviewRow[];
  steps: Array<{
    stepIndex: number;
    type: PipelineStep['type'];
    matchedRows: number;
    reason?: 'error' | 'timeout' | 'overload';
  }>;
}

export interface PreviewResult {
  steps: Array<{ step: PipelineStep; extracted: Record<string, unknown>; error?: string }>;
  merged: Record<string, unknown>;
}

export interface CreatePipelineInput {
  name: string;
  description?: string;
  steps: PipelineStep[];
  enabled?: boolean;
  projectId?: string;
}

/** Steps a pipeline can be saved with, and the ones of it that run. */
export const MAX_PIPELINE_STEPS = 50;

export interface UpdatePipelineInput {
  name?: string;
  description?: string;
  steps?: PipelineStep[];
  enabled?: boolean;
}

function extractErrorMessage(error: any, fallback: string): string {
  if (error.details?.length > 0) {
    const d = error.details[0];
    if (d.path?.[0] === 'steps' && typeof d.path[1] === 'number') {
      const step = `Step ${d.path[1] + 1}`;
      const name = d.path.slice(2).join('.');
      if (!name) return `${step}: ${d.message}`;
      const missing = d.code === 'too_small' || (d.code === 'invalid_type' && /undefined/.test(d.message));
      return missing ? `${step}: ${name} is required` : `${step}: ${name}: ${d.message}`;
    }
    const field = d.path?.length ? `${d.path.join('.')}: ` : '';
    return `${field}${d.message}`;
  }
  return error.error || fallback;
}

async function fetchWithAuth(url: string, options: RequestInit = {}): Promise<Response> {
  const token = getAuthToken();
  const headers: HeadersInit = {
    ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
    ...(options.headers || {}),
  };

  return fetch(url, {
    ...options,
    headers,
    credentials: 'include',
  });
}

export const logPipelineAPI = {
  /**
   * List all pipelines for an organization
   */
  async list(organizationId: string, projectId?: string): Promise<PipelineList> {
    const params = new URLSearchParams({ organizationId });
    if (projectId) params.set('projectId', projectId);

    const response = await fetchWithAuth(`${getApiUrl()}/api/v1/log-pipelines?${params}`);

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Failed to fetch pipelines' }));
      throw new Error(error.error || 'Failed to fetch pipelines');
    }

    const data = await response.json();
    return { pipelines: data.pipelines, unreadableLogs24h: data.unreadableLogs24h ?? 0 };
  },

  /**
   * Get a single pipeline
   */
  async get(id: string, organizationId: string): Promise<Pipeline> {
    const params = new URLSearchParams({ organizationId });
    const response = await fetchWithAuth(`${getApiUrl()}/api/v1/log-pipelines/${id}?${params}`);

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Failed to fetch pipeline' }));
      throw new Error(error.error || 'Failed to fetch pipeline');
    }

    const data = await response.json();
    return data.pipeline;
  },

  /**
   * Create a new pipeline
   */
  async create(organizationId: string, input: CreatePipelineInput): Promise<Pipeline> {
    const params = new URLSearchParams({ organizationId });
    const response = await fetchWithAuth(`${getApiUrl()}/api/v1/log-pipelines?${params}`, {
      method: 'POST',
      body: JSON.stringify(input),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Failed to create pipeline' }));
      throw apiErrorWithCode({ ...error, error: extractErrorMessage(error, 'Failed to create pipeline') }, 'Failed to create pipeline', response.status);
    }

    const data = await response.json();
    return data.pipeline;
  },

  /**
   * Update a pipeline
   */
  async update(
    id: string,
    organizationId: string,
    input: UpdatePipelineInput
  ): Promise<Pipeline> {
    const params = new URLSearchParams({ organizationId });
    const response = await fetchWithAuth(`${getApiUrl()}/api/v1/log-pipelines/${id}?${params}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Failed to update pipeline' }));
      throw new Error(extractErrorMessage(error, 'Failed to update pipeline'));
    }

    const data = await response.json();
    return data.pipeline;
  },

  /**
   * Delete a pipeline
   */
  async delete(id: string, organizationId: string): Promise<void> {
    const params = new URLSearchParams({ organizationId });
    const response = await fetchWithAuth(`${getApiUrl()}/api/v1/log-pipelines/${id}?${params}`, {
      method: 'DELETE',
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Failed to delete pipeline' }));
      throw new Error(error.error || 'Failed to delete pipeline');
    }
  },

  /**
   * Preview pipeline execution on a sample log
   */
  async preview(
    organizationId: string,
    steps: PipelineStep[],
    message: string,
    metadata?: Record<string, unknown>
  ): Promise<PreviewResult> {
    const params = new URLSearchParams({ organizationId });
    const response = await fetchWithAuth(`${getApiUrl()}/api/v1/log-pipelines/preview?${params}`, {
      method: 'POST',
      body: JSON.stringify({ steps, message, metadata }),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Failed to preview pipeline' }));
      throw new Error(extractErrorMessage(error, 'Failed to preview pipeline'));
    }

    return response.json();
  },

  /**
   * Try the steps on the latest logs of a project. Stores nothing.
   */
  async previewRows(
    organizationId: string,
    projectId: string,
    steps: PipelineStep[],
    limit: number
  ): Promise<PreviewRowsResult> {
    const params = new URLSearchParams({ organizationId });
    const response = await fetchWithAuth(`${getApiUrl()}/api/v1/log-pipelines/preview-rows?${params}`, {
      method: 'POST',
      body: JSON.stringify({ projectId, steps, limit }),
    });

    if (response.status === 429) throw new Error('Too many runs. Wait a minute and try again.');
    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Failed to preview pipeline' }));
      throw new Error(extractErrorMessage(error, 'Failed to preview pipeline'));
    }

    return response.json();
  },

  /**
   * Read a YAML file without storing anything
   */
  async parseYaml(organizationId: string, yaml: string): Promise<PipelineYaml> {
    const params = new URLSearchParams({ organizationId });
    const response = await fetchWithAuth(`${getApiUrl()}/api/v1/log-pipelines/parse-yaml?${params}`, {
      method: 'POST',
      body: JSON.stringify({ yaml }),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Failed to read the YAML' }));
      throw new Error(extractErrorMessage(error, 'Failed to read the YAML'));
    }

    return response.json();
  },

  /**
   * Import pipeline from YAML
   */
  async importYaml(organizationId: string, projectId: string | null, yaml: string): Promise<Pipeline> {
    // The backend reads the project from the body, not the query string.
    const params = new URLSearchParams({ organizationId });

    const response = await fetchWithAuth(`${getApiUrl()}/api/v1/log-pipelines/import-yaml?${params}`, {
      method: 'POST',
      body: JSON.stringify({ yaml, projectId: projectId ?? null }),
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Failed to import pipeline' }));
      throw apiErrorWithCode({ ...error, error: extractErrorMessage(error, 'Failed to import pipeline') }, 'Failed to import pipeline', response.status);
    }

    const data = await response.json();
    return data.pipeline;
  },
};
