import { getApiUrl } from '$lib/config';
import { getAuthToken } from '$lib/utils/auth';
import type {
  LogLevel,
  MetadataFilter,
  MetadataFilterInput,
  MetricAlertConfig,
  MetricAlertInstancePayload,
  SpanAlertConfig,
} from '@logtide/shared';
import { apiErrorWithCode } from '$lib/utils/capability-error';

export type AlertType = 'threshold' | 'rate_of_change' | 'metric' | 'span';
export type BaselineType = 'same_time_yesterday' | 'same_day_last_week' | 'rolling_7d_avg' | 'percentile_p95';

/** Optional values to prefill the alert builder (create-from-error, duplicate). */
export interface AlertBuilderPrefill {
  name?: string;
  service?: string | null;
  levels?: string[];
  threshold?: number;
  timeWindow?: number;
  alertType?: AlertType;
  baselineType?: BaselineType | null;
  deviationMultiplier?: number | null;
  minBaselineValue?: number | null;
  cooldownMinutes?: number | null;
  sustainedMinutes?: number | null;
  metadataFilters?: MetadataFilterInput[];
  channelIds?: string[];
  projectId?: string | null;
  query?: string;
  renotifyMinutes?: number | null;
}

export interface AlertRule {
  id: string;
  organizationId: string;
  projectId: string | null;
  name: string;
  enabled: boolean;
  service: string | null;
  level: LogLevel[];
  threshold: number;
  timeWindow: number;
  alertType: AlertType;
  baselineType: BaselineType | null;
  deviationMultiplier: number | null;
  minBaselineValue: number | null;
  cooldownMinutes: number | null;
  sustainedMinutes: number | null;
  emailRecipients: string[];
  webhookUrl: string | null;
  channelIds?: string[];
  metadataFilters: MetadataFilter[];
  /** Text query (log search grammar). Absent on payloads from older APIs. */
  query?: string | null;
  /** Lifecycle fields; absent on older payloads, which are treated as ok. */
  state?: 'ok' | 'firing';
  lastTriggeredAt?: string | null;
  lastEvaluatedAt?: string | null;
  snoozedUntil?: string | null;
  renotifyMinutes?: number | null;
  /** Metric rules (alertType 'metric', 1.8): the rule definition. */
  metricConfig?: MetricAlertConfig | null;
  /** Span rules (alertType 'span', 1.9): the rule definition. The project is `projectId`. */
  spanConfig?: SpanAlertConfig | null;
  /** The last failed evaluation (a timeout, say), null when the last one worked. `state` is then as of `lastEvaluatedAt`. */
  lastError?: string | null;
  lastErrorAt?: string | null;
  /** The last time nobody checked the rule for, null when never. */
  lastGap?: { from: string; to: string } | null;
  triggersLast24h?: number;
  createdAt: string;
  updatedAt: string;
}

export interface CreateAlertRuleInput {
  organizationId: string;
  projectId?: string | null;
  name: string;
  enabled?: boolean;
  service?: string | null;
  /** Log rules: required. Metric rules: omitted. */
  level?: LogLevel[];
  threshold?: number;
  timeWindow?: number;
  alertType?: AlertType;
  baselineType?: BaselineType | null;
  deviationMultiplier?: number | null;
  minBaselineValue?: number | null;
  cooldownMinutes?: number | null;
  sustainedMinutes?: number | null;
  emailRecipients?: string[];
  webhookUrl?: string | null;
  channelIds?: string[];
  metadataFilters?: MetadataFilterInput[];
  query?: string | null;
  renotifyMinutes?: number | null;
  /** Required on metric rules. */
  metricConfig?: MetricAlertConfig;
  /** Required on span rules, together with `projectId`. */
  spanConfig?: SpanAlertConfig;
}

export interface UpdateAlertRuleInput {
  name?: string;
  enabled?: boolean;
  service?: string | null;
  level?: LogLevel[];
  threshold?: number;
  timeWindow?: number;
  alertType?: AlertType;
  baselineType?: BaselineType | null;
  deviationMultiplier?: number | null;
  minBaselineValue?: number | null;
  cooldownMinutes?: number | null;
  sustainedMinutes?: number | null;
  emailRecipients?: string[];
  webhookUrl?: string | null;
  channelIds?: string[];
  metadataFilters?: MetadataFilterInput[];
  query?: string | null;
  renotifyMinutes?: number | null;
  metricConfig?: MetricAlertConfig;
  spanConfig?: SpanAlertConfig;
}

export interface GetAlertsOptions {
  projectId?: string;
  enabledOnly?: boolean;
}

export interface AlertHistory {
  id: string;
  ruleId: string;
  ruleName: string;
  projectId: string | null;
  projectName: string | null;
  triggeredAt: string;
  logCount: number;
  notified: boolean;
  error: string | null;
  // Alert rule details
  threshold: number;
  timeWindow: number;
  service: string | null;
  level: LogLevel[];
  alertType: AlertType;
  query?: string | null;
  metadataFilters?: MetadataFilter[];
  /** Metric rules: the instance (value, labels, unit) the notification was about. */
  metricMetadata?: MetricAlertInstancePayload | null;
  baselineMetadata: {
    baseline_value: number;
    current_value: number;
    deviation_ratio: number;
    baseline_type: BaselineType;
    evaluation_time: string;
  } | null;
}

export interface GetHistoryOptions {
  projectId?: string;
  ruleId?: string;
  limit?: number;
  offset?: number;
}

// Preview types
export type PreviewRange = '1d' | '7d' | '14d' | '30d';

export interface PreviewAlertRuleInput {
  organizationId: string;
  projectId?: string | null;
  service?: string | null;
  level: LogLevel[];
  threshold: number;
  timeWindow: number;
  previewRange: PreviewRange;
  query?: string;
  metadataFilters?: MetadataFilterInput[];
}

export interface PreviewIncident {
  id: string;
  startTime: string;
  endTime: string;
  durationMinutes: number;
  triggerCount: number;
  peakValue: number;
  averageValue: number;
  sampleLogs: Array<{
    time: string;
    service: string;
    level: string;
    message: string;
    traceId?: string;
  }>;
}

export interface PreviewStatistics {
  incidents: {
    averageDuration: number;
    maxDuration: number;
    minDuration: number;
  };
  temporalPatterns: {
    byDayOfWeek: Array<{ day: string; count: number }>;
    byHourOfDay: Array<{ hour: number; count: number }>;
  };
  thresholdAnalysis: {
    percentAboveThreshold: number;
    p50Value: number;
    p95Value: number;
    p99Value: number;
  };
}

export interface PreviewSuggestion {
  type: 'threshold_too_low' | 'threshold_too_high' | 'time_based_pattern' | 'no_data';
  severity: 'info' | 'warning';
  message: string;
  detail?: string;
  recommendedValue?: number;
}

export interface PreviewAlertRuleOutput {
  summary: {
    totalTriggers: number;
    totalIncidents: number;
    affectedServices: string[];
    timeRange: {
      from: string;
      to: string;
    };
  };
  incidents: PreviewIncident[];
  statistics: PreviewStatistics;
  suggestions: PreviewSuggestion[];
}

/** Body of `POST /api/v1/alerts/span-preview`. */
export interface SpanAlertPreviewInput {
  projectId: string;
  spanConfig: SpanAlertConfig;
}

export interface SpanAlertPreviewPoint {
  time: string;
  /** null: no value in this bucket (too few stored spans, or no spans for a duration or rate). */
  value: number | null;
  stored: number;
}

export interface SpanAlertPreview {
  from: string;
  to: string;
  bucketSeconds: number;
  threshold: number;
  /** True when sampling made some of the numbers estimates. */
  estimated: boolean;
  /** More groups existed than the preview shows (top 5). */
  groupsCapped: boolean;
  /** Runs of breaching buckets that reach `forEvaluations`, summed over the groups shown. */
  wouldFire: number;
  groups: Array<{ values: Array<string | null>; points: SpanAlertPreviewPoint[] }>;
}

export class AlertsAPI {
  private getToken: () => string | null;

  constructor(getToken: () => string | null) {
    this.getToken = getToken;
  }

  private async request(endpoint: string, options: RequestInit = {}) {
    const token = this.getToken();

    const response = await fetch(`${getApiUrl()}${endpoint}`, {
      ...options,
      headers: {
        ...(options.body ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...options.headers,
      },
    });

    if (!response.ok) {
      const error = await response.json().catch(() => ({ error: 'Request failed' }));
      // Keeps the backend `code` so a plan limit can be explained (capability errors).
      throw apiErrorWithCode(
        { ...error, error: error.error || error.message || undefined },
        `HTTP ${response.status}`,
        response.status
      );
    }

    if (response.status === 204) {
      return null;
    }

    return response.json();
  }

  async getAlertRules(
    organizationId: string,
    options: GetAlertsOptions = {}
  ): Promise<{ alertRules: AlertRule[] }> {
    const params = new URLSearchParams({ organizationId });
    if (options.projectId) params.append('projectId', options.projectId);
    if (options.enabledOnly) params.append('enabledOnly', 'true');

    return this.request(`/api/v1/alerts?${params.toString()}`);
  }

  async getAlertRule(
    id: string,
    organizationId: string
  ): Promise<{ alertRule: AlertRule }> {
    return this.request(`/api/v1/alerts/${id}?organizationId=${organizationId}`);
  }

  async createAlertRule(input: CreateAlertRuleInput): Promise<{ alertRule: AlertRule }> {
    return this.request('/api/v1/alerts', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  async updateAlertRule(
    organizationId: string,
    id: string,
    input: UpdateAlertRuleInput
  ): Promise<{ alertRule: AlertRule }> {
    return this.request(`/api/v1/alerts/${id}?organizationId=${organizationId}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    });
  }

  async deleteAlertRule(id: string, organizationId: string): Promise<void> {
    return this.request(`/api/v1/alerts/${id}?organizationId=${organizationId}`, {
      method: 'DELETE',
    });
  }

  async snoozeAlertRule(
    organizationId: string,
    id: string,
    until: string
  ): Promise<{ alertRule: AlertRule }> {
    return this.request(
      `/api/v1/alerts/${id}/snooze?organizationId=${encodeURIComponent(organizationId)}`,
      { method: 'POST', body: JSON.stringify({ until }) }
    );
  }

  async unsnoozeAlertRule(
    organizationId: string,
    id: string
  ): Promise<{ alertRule: AlertRule }> {
    return this.request(
      `/api/v1/alerts/${id}/snooze?organizationId=${encodeURIComponent(organizationId)}`,
      { method: 'DELETE' }
    );
  }

  async getAlertHistory(
    organizationId: string,
    options: GetHistoryOptions = {}
  ): Promise<{ history: AlertHistory[]; total: number }> {
    const params = new URLSearchParams({ organizationId });
    if (options.projectId) params.append('projectId', options.projectId);
    if (options.ruleId) params.append('ruleId', options.ruleId);
    if (options.limit) params.append('limit', options.limit.toString());
    if (options.offset) params.append('offset', options.offset.toString());

    return this.request(`/api/v1/alerts/history?${params.toString()}`);
  }

  async previewAlertRule(
    input: PreviewAlertRuleInput
  ): Promise<{ preview: PreviewAlertRuleOutput }> {
    return this.request('/api/v1/alerts/preview', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  /** Chart of the measure over the last 24 hours (6 hours for 1 minute windows) with the threshold. */
  async previewSpan(input: SpanAlertPreviewInput, options: { signal?: AbortSignal } = {}): Promise<SpanAlertPreview> {
    return this.request('/api/v1/alerts/span-preview', {
      method: 'POST',
      body: JSON.stringify(input),
      signal: options.signal,
    });
  }
}

export const alertsAPI = new AlertsAPI(getAuthToken);
