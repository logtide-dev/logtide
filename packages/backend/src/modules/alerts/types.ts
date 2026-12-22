import type { LogLevel, MetadataFilter, MetricAlertInstancePayload } from '@logtide/shared';
import type { AlertType, BaselineMetadata } from '../../database/types.js';

/** Notification kinds that carry an alert_history row. */
export type AlertNotificationKind = 'triggered' | 'renotify';

/**
 * Job data of a firing notification on the `alert-notifications` queue.
 * `kind` is absent on Sigma detection jobs and on jobs left by a pre-1.6
 * worker: those keep the pre-1.6 behaviour (triggered copy, rule channels
 * only, markAsNotified only when historyId is set).
 */
export interface AlertNotificationData {
  historyId: string;
  rule_id: string;
  rule_name: string;
  organization_id: string;
  project_id: string | null;
  log_count: number;
  threshold: number;
  time_window: number;
  /** Sigma jobs: the addresses set on the rule, or on its override. Not read for alert rules (use channels). */
  email_recipients: string[];
  webhook_url?: string | null;
  // Rate-of-change metadata (present only for rate_of_change alerts)
  baseline_metadata?: {
    baseline_value: number;
    current_value: number;
    deviation_ratio: number;
    baseline_type: string;
    evaluation_time: string;
  };
  // 1.6 lifecycle fields (absent on Sigma and pre-1.6 jobs)
  kind?: AlertNotificationKind;
  /** Which routing applies: Sigma detections carry 'sigma'; absent means 'alert'. */
  event_type?: 'alert' | 'sigma';
  /** Sigma jobs only: the detections of this notice, to find their incidents. */
  detection_ids?: string[];
  /** Sigma jobs only: rule level, used by the detection email. */
  rule_level?: string;
  /** Sigma jobs only: everybody else already heard of it from the incident. */
  own_recipients_only?: boolean;
  /** Sigma jobs only: service of the first matching log. */
  service?: string;
  /** Sigma jobs only: author of the rule, when it has one. */
  rule_author?: string;
  /** Sigma jobs only: notices of the rule its cooldown held back since the last one. */
  held_notices?: number;
  /** ISO start of the firing episode (the rule's last_triggered_at). */
  firing_since?: string;
  incident_id?: string | null;
  /** 1.8 metric rules: the rule kind and the instance (labels, value) this notification is about. */
  alert_type?: AlertType;
  metric?: MetricAlertInstancePayload;
}

/** Job data of a resolution: sends only the `alert.resolved` webhook event. */
export interface AlertResolvedNotificationData {
  kind: 'resolved';
  rule_id: string;
  rule_name: string;
  organization_id: string;
  project_id: string | null;
  alert_type: AlertType;
  log_count: number;
  threshold: number;
  time_window: number;
  firing_since: string;
  resolved_at: string;
  incident_id: string | null;
  /** The rule's newest incident when it was disabled or deleted, for its TLP label. */
  about_incident_id?: string;
  /**
   * Channels the rule had when the resolve was queued. Set when a rule is
   * disabled or deleted while firing: the rule's channel links may be gone by
   * the time the job runs.
   */
  channel_ids?: string[];
  /** 1.8 metric rules: the instance that resolved. */
  metric?: MetricAlertInstancePayload;
}

/**
 * Job data about rules whose evaluation fails (see rule-health.ts): people are told once
 * when it lasts (`checks_failing`) and once when it works again (`checks_recovered`).
 * `checks_stopped`: a failing rule was turned off or deleted, only closes the PagerDuty incident.
 */
export interface AlertChecksNotificationData {
  kind: 'checks_failing' | 'checks_recovered' | 'checks_stopped';
  /** The first of `rules`, for the worker's log lines. */
  rule_id: string;
  rule_name: string;
  organization_id: string;
  /** ISO time the message was first due; stays the same when it is offered again. */
  at: string;
  /** ISO time it was handed to the queue. */
  offered_at: string;
  /** Rules of the organization the on-call incident is still about once this message is out; 0 closes it. */
  still_failing: number;
  rules: Array<{
    id: string;
    name: string;
    project_id: string | null;
    alert_type: AlertType;
    firing: boolean;
    /** ISO time of the first failure in a row; null once it works again. */
    since: string | null;
    error: string | null;
  }>;
}

export type AlertNotificationJobData =
  | AlertNotificationData
  | AlertResolvedNotificationData
  | AlertChecksNotificationData;

/** A notification produced by one evaluation run, ready to enqueue. */
export type AlertTriggeredResult = AlertNotificationData & {
  kind: AlertNotificationKind;
  firing_since: string;
  incident_id: string | null;
};

export type AlertEvaluationResult = AlertTriggeredResult | AlertResolvedNotificationData | AlertChecksNotificationData;

/**
 * Metadata stored on the alert incident (F4 source event) so the incident
 * source panel can show the rule summary and build "Show matched logs".
 */
export interface AlertIncidentMetadata {
  ruleId: string;
  alertType: AlertType;
  notification: AlertNotificationKind | null;
  historyId: string | null;
  logCount: number;
  threshold: number;
  /** minutes */
  timeWindow: number;
  level: LogLevel[];
  service: string | null;
  query: string | null;
  metadataFilters: MetadataFilter[];
  /** ISO, now - time_window */
  windowFrom: string;
  /** ISO, the evaluation time */
  windowTo: string;
  baselineMetadata: BaselineMetadata | null;
  /** 1.8 metric rules: the instance of this event. */
  metric?: MetricAlertInstancePayload;
}
