import type { Project } from '@logtide/shared';
import { apiErrorMessage } from '$lib/utils/email-verification';
import { getApiBaseUrl } from '$lib/config';
import { getAuthToken } from '$lib/utils/auth';
import { apiErrorWithCode } from '$lib/utils/capability-error';

export interface CreateProjectInput {
  organizationId: string;
  name: string;
  description?: string;
}

export interface UpdateProjectInput {
  name?: string;
  description?: string;
  slug?: string;
  statusPageVisibility?: 'disabled' | 'public' | 'password' | 'members_only';
  statusPagePassword?: string;
}

export interface ProjectSkewHealth {
  count24h: number;
  maxPastMs: number;
  maxFutureMs: number;
  lastSeenAt: string;
}

export interface ProjectSkewHealthMap {
  logs: ProjectSkewHealth | null;
  spans: ProjectSkewHealth | null;
  metrics: ProjectSkewHealth | null;
}

export interface ProjectStats {
  logs24h: number;
  errors24h: number;
  /** 24 hourly buckets, oldest to newest. */
  hourly: number[];
  openIncidents: number;
}

export interface ProjectSummary {
  logs24h: number | null;
  openErrorGroups: number | null;
  tracesP95Ms: number | null;
  uptime30dPct: number | null;
  monitorCount: number | null;
  openIncidents: number | null;
}

/** A project as the settings page reads it; `traceSampleRate` is absent until the backend sends it (read as 100). */
export type ProjectWithSampling = Project & { traceSampleRate?: number };

export interface TraceSampling {
  /** Percent of traces kept, 0.1 to 100. */
  rate: number;
  storedSpans7d: number;
  sampledOutSpans7d: number;
  sampledOutSpans24h: number;
  /** False when usage metering is off: the span counts are then not recorded and say nothing. */
  meteringEnabled: boolean;
}

function toTraceSampling(body: Partial<TraceSampling> | null): TraceSampling {
  const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);
  return {
    rate: typeof body?.rate === 'number' && Number.isFinite(body.rate) ? body.rate : 100,
    storedSpans7d: count(body?.storedSpans7d),
    sampledOutSpans7d: count(body?.sampledOutSpans7d),
    sampledOutSpans24h: count(body?.sampledOutSpans24h),
    meteringEnabled: body?.meteringEnabled !== false,
  };
}

export class ProjectsAPI {
  constructor(private getToken: () => string | null) {}

  private async request(
    path: string,
    options: RequestInit = {}
  ): Promise<Response> {
    const token = this.getToken();
    if (!token) {
      throw new Error('Not authenticated');
    }

    const response = await fetch(`${getApiBaseUrl()}${path}`, {
      ...options,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        Authorization: `Bearer ${token}`,
        ...options.headers,
      },
    });

    return response;
  }

  async getProjects(
    organizationId: string,
    options: { includeDeleted?: boolean } = {},
  ): Promise<{ projects: Project[] }> {
    const params = new URLSearchParams({ organizationId });
    if (options.includeDeleted) params.set('includeDeleted', 'true');
    const response = await this.request(`/projects?${params}`);

    if (!response.ok) {
      throw new Error('Failed to fetch projects');
    }

    return response.json();
  }

  async getStats(organizationId: string): Promise<{ projects: Record<string, ProjectStats> }> {
    const response = await this.request(
      `/projects/stats?${new URLSearchParams({ organizationId })}`,
    );

    if (!response.ok) {
      throw new Error('Failed to fetch project stats');
    }

    return response.json();
  }

  async getProjectSummary(id: string): Promise<ProjectSummary> {
    const response = await this.request(`/projects/${id}/summary`);

    if (!response.ok) {
      throw new Error('Failed to fetch project summary');
    }

    return response.json();
  }

  async getProjectDataAvailability(
    organizationId: string,
  ): Promise<{ logs: string[]; traces: string[]; metrics: string[] }> {
    const response = await this.request(
      `/projects/data-availability?organizationId=${organizationId}`,
    );

    if (!response.ok) {
      throw new Error('Failed to fetch project data availability');
    }

    return response.json();
  }

  async getProjectCapabilities(
    id: string,
  ): Promise<{ hasWebVitals: boolean; hasSessions: boolean }> {
    const response = await this.request(`/projects/${id}/capabilities`);

    if (!response.ok) {
      throw new Error('Failed to fetch project capabilities');
    }

    return response.json();
  }

  async getIngestionHealth(id: string): Promise<{ skew: ProjectSkewHealthMap }> {
    const response = await this.request(`/projects/${id}/ingestion-health`);

    if (!response.ok) {
      throw new Error('Failed to fetch project ingestion health');
    }

    return response.json();
  }

  async getProject(id: string): Promise<{ project: Project }> {
    const response = await this.request(`/projects/${id}`);

    if (!response.ok) {
      throw new Error('Failed to fetch project');
    }

    return response.json();
  }

  async createProject(
    input: CreateProjectInput
  ): Promise<{ project: Project }> {
    const response = await this.request('/projects', {
      method: 'POST',
      body: JSON.stringify(input),
    });

    if (!response.ok) {
      const error = await response.json();
      throw new Error(apiErrorMessage(error.error, 'Failed to create project'));
    }

    return response.json();
  }

  async updateProject(
    organizationId: string,
    id: string,
    input: UpdateProjectInput
  ): Promise<{ project: Project }> {
    const response = await this.request(`/projects/${id}?organizationId=${organizationId}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    });

    if (!response.ok) {
      const error = await response.json();
      throw apiErrorWithCode(error, 'Failed to update project');
    }

    return response.json();
  }

  async deleteProject(organizationId: string, id: string): Promise<void> {
    const response = await this.request(`/projects/${id}?organizationId=${organizationId}`, {
      method: 'DELETE',
    });

    if (!response.ok) {
      throw new Error('Failed to delete project');
    }
  }

  async getTraceSampling(id: string): Promise<TraceSampling> {
    const response = await this.request(`/projects/${id}/trace-sampling`);
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(apiErrorMessage((error as { error?: string }).error, 'Failed to load the sampling setting'));
    }
    return toTraceSampling(await response.json());
  }

  async setTraceSampling(id: string, rate: number): Promise<TraceSampling> {
    const response = await this.request(`/projects/${id}/trace-sampling`, {
      method: 'PUT',
      body: JSON.stringify({ rate }),
    });
    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error(apiErrorMessage((error as { error?: string }).error, 'Failed to save the sampling setting'));
    }
    return toTraceSampling(await response.json());
  }

  async restoreProject(organizationId: string, id: string): Promise<{ project: Project }> {
    const response = await this.request(`/projects/${id}/restore?organizationId=${organizationId}`, {
      method: 'POST',
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({}));
      throw new Error((error as { error?: string }).error || 'Failed to restore project');
    }

    return response.json();
  }
}

export const projectsAPI = new ProjectsAPI(getAuthToken);
