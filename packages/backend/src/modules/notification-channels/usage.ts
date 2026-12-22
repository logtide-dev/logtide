/**
 * Where each destination is used, when it last worked and why it stopped. Email
 * is sent directly, so it has no delivery history: only the outcome of its latest
 * sends is kept (email-status.ts).
 */
import { sql } from 'kysely';
import type { NotificationEventType } from '@logtide/shared';
import { db } from '../../database/connection.js';
import { capabilities } from '../../capabilities/index.js';
import { deliverySecrets, redactText } from '../webhooks/redact.js';
import { CHANNEL_EMAIL_PREFIX } from '../../lib/email-status.js';

export type UsageRuleKind = 'alert_rule' | 'sigma_rule' | 'monitor' | 'error_group' | 'detector' | 'project_health';

export interface ChannelUsage {
  /** `otherDestinations`: enabled destinations the rule keeps without this one. */
  rules: {
    kind: UsageRuleKind;
    id: string;
    name: string;
    otherDestinations: number;
    /** Without any destination it sends nothing: the routing defaults do not apply to it. */
    noFallback?: boolean;
  }[];
  /** Incidents still open that send their updates here. */
  openIncidents: number;
  defaults: { eventType: NotificationEventType; otherDestinations: number }[];
  lastDeliveredAt: Date | null;
  /** Only when nothing was delivered after it. */
  lastError: { message: string; at: Date } | null;
}

interface Link {
  groupId: string;
  name: string;
  channelId: string;
  enabled: boolean;
  noFallback?: boolean;
}

const RULE_SOURCES = [
  { kind: 'alert_rule', link: 'alert_rule_channels', column: 'alert_rule_id', table: 'alert_rules', name: sql`r.name` },
  { kind: 'monitor', link: 'monitor_channels', column: 'monitor_id', table: 'monitors', name: sql`r.name` },
  {
    kind: 'error_group',
    link: 'error_group_channels',
    column: 'error_group_id',
    table: 'error_groups',
    name: sql`left(concat_ws(': ', r.exception_type, r.exception_message), 120)`,
  },
] as const;

/** For each link, how many other enabled destinations its group has. */
function withOthers(links: Link[]): (Link & { otherDestinations: number })[] {
  const enabled = new Map<string, number>();
  for (const link of links) {
    enabled.set(link.groupId, (enabled.get(link.groupId) ?? 0) + (link.enabled ? 1 : 0));
  }
  return links.map((link) => ({
    ...link,
    otherDestinations: enabled.get(link.groupId)! - (link.enabled ? 1 : 0),
  }));
}

/** Each side of it has its own partial index (migration 110): keep the conditions in step. */
export function historyQuery(organizationId: string) {
  return sql<{
    id: string;
    delivered_at: Date | null;
    error_at: Date | null;
    last_error: string | null;
    url: string | null;
    metadata: unknown;
  }>`
      SELECT c.id,
             COALESCE(ok.updated_at, (mail.value->>'lastSuccessAt')::timestamptz) AS delivered_at,
             COALESCE(bad.updated_at, (mail.value->>'lastFailureAt')::timestamptz) AS error_at,
             COALESCE(bad.last_error, mail.value->>'lastError') AS last_error,
             bad.url, bad.metadata
      FROM notification_channels c
      LEFT JOIN system_settings mail
        ON c.type = 'email' AND mail.key = ${CHANNEL_EMAIL_PREFIX}::text || c.id::text
      LEFT JOIN LATERAL (
        SELECT d.updated_at FROM webhook_deliveries d
        WHERE d.organization_id = c.organization_id AND d.metadata->>'channelId' = c.id::text
          AND d.status = 'delivered'
        ORDER BY d.updated_at DESC LIMIT 1
      ) ok ON true
      LEFT JOIN LATERAL (
        SELECT d.updated_at, d.last_error, d.url, d.metadata FROM webhook_deliveries d
        WHERE d.organization_id = c.organization_id AND d.metadata->>'channelId' = c.id::text
          AND d.status <> 'delivered' AND d.last_error IS NOT NULL
          -- A message replaced by a newer one did not fail.
          AND d.last_error NOT LIKE 'superseded by %'
        ORDER BY d.updated_at DESC LIMIT 1
      ) bad ON true
      WHERE c.organization_id = ${organizationId}
  `;
}

/**
 * The channels a Sigma rule really notifies: those of the override when the
 * organization changed them on a synced or pack rule, else its own.
 */
function sigmaLinks(organizationId: string) {
  return sql<Link>`
    SELECT r.id AS "groupId", r.title AS name, c.id AS "channelId", c.enabled
    FROM (
      SELECT l.sigma_rule_id, l.channel_id FROM sigma_rule_channels l
      WHERE NOT EXISTS (
        SELECT 1 FROM sigma_rule_overrides o
        WHERE o.sigma_rule_id = l.sigma_rule_id AND o.organization_id = ${organizationId}
          AND o.channel_ids IS NOT NULL
      )
      UNION
      SELECT o.sigma_rule_id, unnest(o.channel_ids) FROM sigma_rule_overrides o
      WHERE o.organization_id = ${organizationId}
    ) l
    JOIN notification_channels c ON c.id = l.channel_id
    JOIN sigma_rules r ON r.id = l.sigma_rule_id
    WHERE c.organization_id = ${organizationId} AND r.organization_id = ${organizationId}
    ORDER BY 2, 1
  `;
}

/** Anomaly detectors with destinations of their own. */
function detectorLinks(organizationId: string) {
  // Impossible travel tells nobody else unless it opens incidents.
  return sql<Link>`
    SELECT d.id AS "groupId", d.name, c.id AS "channelId", c.enabled,
           (d.type = 'impossible_travel' AND NOT d.opens_incident) AS "noFallback"
    FROM detectors d
    JOIN notification_channels c ON c.id = ANY(d.channel_ids)
    WHERE d.organization_id = ${organizationId} AND c.organization_id = ${organizationId}
    ORDER BY d.name, d.id
  `;
}

/** Projects that send their health notifications to chosen destinations. */
function healthLinks(organizationId: string) {
  return sql<Link>`
    SELECT p.id AS "groupId", p.name, c.id AS "channelId", c.enabled
    FROM project_notification_settings s
    JOIN projects p ON p.id = s.project_id
    JOIN notification_channels c ON c.id = ANY(s.health_channel_ids)
    WHERE s.organization_id = ${organizationId} AND p.organization_id = ${organizationId}
      AND c.organization_id = ${organizationId}
    ORDER BY p.name, p.id
  `;
}

export async function getChannelUsage(organizationId: string): Promise<Record<string, ChannelUsage>> {
  const errorsEnabled = await capabilities.has(organizationId, 'errors.enabled');
  const sources = RULE_SOURCES.filter((s) => s.kind !== 'error_group' || errorsEnabled);

  const [history, defaults, health, sigma, detectors, incidents, ...rules] = await Promise.all([
    historyQuery(organizationId).execute(db),
    sql<Link>`
      SELECT d.event_type AS "groupId", d.event_type AS name, c.id AS "channelId", c.enabled
      FROM organization_default_channels d
      JOIN notification_channels c ON c.id = d.channel_id
      WHERE d.organization_id = ${organizationId} AND c.organization_id = ${organizationId}
      ORDER BY d.event_type
    `.execute(db),
    healthLinks(organizationId).execute(db),
    sigmaLinks(organizationId).execute(db),
    detectorLinks(organizationId).execute(db),
    sql<{ channelId: string; count: number }>`
      SELECT l.channel_id AS "channelId", count(*)::int AS count
      FROM incident_channels l
      JOIN incidents i ON i.id = l.incident_id
      JOIN notification_channels c ON c.id = l.channel_id
      WHERE i.organization_id = ${organizationId} AND c.organization_id = ${organizationId}
        AND i.status IN ('open', 'investigating')
      GROUP BY l.channel_id
    `.execute(db),
    ...sources.map((s) =>
      sql<Link>`
        SELECT r.id AS "groupId", ${s.name} AS name, c.id AS "channelId", c.enabled
        FROM ${sql.table(s.link)} l
        JOIN notification_channels c ON c.id = l.channel_id
        JOIN ${sql.table(s.table)} r ON r.id = ${sql.ref(`l.${s.column}`)}
        WHERE c.organization_id = ${organizationId} AND r.organization_id = ${organizationId}
        ORDER BY 2, 1
      `.execute(db)
    ),
  ]);

  const usage: Record<string, ChannelUsage> = {};
  for (const row of history.rows) {
    const newerError = row.error_at && (!row.delivered_at || row.error_at > row.delivered_at);
    usage[row.id] = {
      rules: [],
      openIncidents: 0,
      defaults: [],
      lastDeliveredAt: row.delivered_at,
      lastError: newerError
        ? {
            // An email error is kept already without addresses and credentials.
            message: row.url
              ? redactText(row.last_error!, deliverySecrets({ url: row.url, metadata: row.metadata }))
              : row.last_error!,
            at: row.error_at!,
          }
        : null,
    };
  }

  const addRules = (kind: UsageRuleKind, links: Link[]) => {
    for (const link of withOthers(links)) {
      usage[link.channelId]?.rules.push({
        kind,
        id: link.groupId,
        name: link.name,
        otherDestinations: link.otherDestinations,
        ...(link.noFallback ? { noFallback: true } : {}),
      });
    }
  };
  rules.forEach((result, i) => addRules(sources[i].kind, result.rows));
  addRules('sigma_rule', sigma.rows);
  addRules('detector', detectors.rows);
  addRules('project_health', health.rows);
  for (const row of incidents.rows) {
    if (usage[row.channelId]) usage[row.channelId].openIncidents = row.count;
  }
  for (const link of withOthers(defaults.rows)) {
    usage[link.channelId]?.defaults.push({
      eventType: link.groupId as NotificationEventType,
      otherDestinations: link.otherDestinations,
    });
  }

  return usage;
}
