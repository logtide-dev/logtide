/**
 * Where each destination is used, when it last worked and why it stopped. Email
 * is sent directly, so it has no delivery history.
 */
import { sql } from 'kysely';
import type { NotificationEventType } from '@logtide/shared';
import { db } from '../../database/connection.js';
import { capabilities } from '../../capabilities/index.js';
import { deliverySecrets, redactText } from '../webhooks/redact.js';

export type UsageRuleKind = 'alert_rule' | 'sigma_rule' | 'monitor' | 'error_group' | 'project_health';

export interface ChannelUsage {
  /** `otherDestinations`: enabled destinations the rule keeps without this one. */
  rules: { kind: UsageRuleKind; id: string; name: string; otherDestinations: number }[];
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
}

const RULE_SOURCES = [
  { kind: 'alert_rule', link: 'alert_rule_channels', column: 'alert_rule_id', table: 'alert_rules', name: sql`r.name` },
  { kind: 'sigma_rule', link: 'sigma_rule_channels', column: 'sigma_rule_id', table: 'sigma_rules', name: sql`r.title` },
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
      SELECT c.id, ok.updated_at AS delivered_at, bad.updated_at AS error_at,
             bad.last_error, bad.url, bad.metadata
      FROM notification_channels c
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

  const [history, defaults, health, ...rules] = await Promise.all([
    historyQuery(organizationId).execute(db),
    sql<Link>`
      SELECT d.event_type AS "groupId", d.event_type AS name, c.id AS "channelId", c.enabled
      FROM organization_default_channels d
      JOIN notification_channels c ON c.id = d.channel_id
      WHERE d.organization_id = ${organizationId} AND c.organization_id = ${organizationId}
      ORDER BY d.event_type
    `.execute(db),
    healthLinks(organizationId).execute(db),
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
      defaults: [],
      lastDeliveredAt: row.delivered_at,
      lastError: newerError
        ? {
            message: redactText(row.last_error!, deliverySecrets({ url: row.url!, metadata: row.metadata })),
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
      });
    }
  };
  rules.forEach((result, i) => addRules(sources[i].kind, result.rows));
  addRules('project_health', health.rows);
  for (const link of withOthers(defaults.rows)) {
    usage[link.channelId]?.defaults.push({
      eventType: link.groupId as NotificationEventType,
      otherDestinations: link.otherDestinations,
    });
  }

  return usage;
}
