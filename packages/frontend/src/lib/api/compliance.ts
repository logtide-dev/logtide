import { getApiUrl } from '$lib/config';
import { getAuthToken } from '$lib/utils/auth';
import type { ComplianceFrameworkId, ComplianceReport } from '@logtide/shared';
import type { SecurityWindow } from './siem';

export interface ReportParams {
  organizationId: string;
  projectId?: string;
  framework: ComplianceFrameworkId;
  window: SecurityWindow;
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  const response = await fetch(`${getApiUrl()}/api/v1/compliance/${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${getAuthToken()}`, ...init.headers },
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw new Error(body.error || 'Request failed');
  }
  return response;
}

function query(params: ReportParams): string {
  const search = new URLSearchParams({ organizationId: params.organizationId, ...params.window });
  if (params.projectId) search.append('projectId', params.projectId);
  return search.toString();
}

export const complianceAPI = {
  async getReport(params: ReportParams): Promise<ComplianceReport> {
    return (await request(`${params.framework}?${query(params)}`)).json();
  },

  async exportCsv(params: ReportParams): Promise<Blob> {
    return (await request(`${params.framework}/export?${query(params)}`)).blob();
  },

  async decide(
    organizationId: string,
    framework: ComplianceFrameworkId,
    tags: Array<{ ruleId: string; control: string; status: 'confirmed' | 'dismissed' }>
  ): Promise<void> {
    await request(`${framework}/tags`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ organizationId, tags }),
    });
  },
};
