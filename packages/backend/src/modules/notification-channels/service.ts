/**
 * Notification Channels Service
 * Manages notification channels and sends notifications through them
 */

import { db } from '../../database/connection.js';
import { capabilities } from '../../capabilities/index.js';
import type {
  NotificationChannelType,
  NotificationEventType,
  ChannelConfig,
  NotificationChannel,
  CreateNotificationChannelInput,
  UpdateNotificationChannelInput,
  NotificationContext,
  DeliveryResult,
  ChannelDisplayType,
} from '@logtide/shared';
import { getChannelDisplayType } from '@logtide/shared';
import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import { CHANNEL_EMAIL_PREFIX } from '../../lib/email-status.js';
import type { NotificationProvider } from './providers/interface.js';
import { EmailProvider } from './providers/email-provider.js';
import { WebhookProvider } from './providers/webhook-provider.js';
import { PagerDutyProvider } from './providers/pagerduty-provider.js';
import { mergeConfigSecrets } from './serialize.js';
import { openConfig, sealConfig } from './channel-secrets.js';
import { cleanConfig, mergeMessagingConfig } from './messaging-config.js';
import { isMessagingType } from './providers/messaging.js';
import { MessagingChannelProvider } from './providers/messaging-channel-provider.js';
import { RECONNECT_MESSAGE } from './render.js';

const OVERRIDES_LIMIT = 200;

/** Columns that hold channel ids in an array, each table with its organization_id. */
const CHANNEL_ID_LISTS = [
  ['detectors', 'channel_ids'],
  ['sigma_rule_overrides', 'channel_ids'],
  ['project_notification_settings', 'health_channel_ids'],
] as const;

export interface RoutingOverride {
  eventType: NotificationEventType;
  kind: 'alert_rule' | 'sigma_rule' | 'monitor' | 'error_group';
  id: string;
  name: string;
  channels: { id: string; name: string; type: ChannelDisplayType }[];
}

export class NotificationChannelsService {
  private providers: Map<NotificationChannelType, NotificationProvider>;

  constructor() {
    this.providers = new Map();
    this.providers.set('email', new EmailProvider());
    this.providers.set('webhook', new WebhookProvider());
    this.providers.set('pagerduty', new PagerDutyProvider());
    for (const type of ['telegram', 'pushover', 'ntfy', 'jsm'] as const) {
      this.providers.set(type, new MessagingChannelProvider(type));
    }
  }

  // ============================================================================
  // CHANNEL CRUD OPERATIONS
  // ============================================================================

  /**
   * Create a new notification channel
   */
  async createChannel(
    organizationId: string,
    input: CreateNotificationChannelInput,
    createdBy?: string
  ): Promise<NotificationChannel> {
    // Validate config using provider
    const provider = this.providers.get(input.type);
    if (!provider) {
      throw new Error(`Unsupported destination type: ${input.type}`);
    }

    const config = isMessagingType(input.type)
      ? (cleanConfig(input.type, input.config) as unknown as ChannelConfig)
      : input.config;

    if (!provider.validateConfig(config)) {
      throw new Error(`Invalid configuration for ${input.type} destination`);
    }

    // Chosen here because the encrypted secrets are bound to the row id.
    const id = randomUUID();
    const channel = await db
      .insertInto('notification_channels')
      .values({
        id,
        organization_id: organizationId,
        name: input.name,
        type: input.type,
        config: sealConfig(input.type, config, { organizationId, rowId: id }),
        description: input.description || null,
        created_by: createdBy || null,
      })
      .returningAll()
      .executeTakeFirstOrThrow();

    return this.mapChannel(channel);
  }

  /** Count notification channels for an organization (capability limit input). */
  async countChannels(organizationId: string): Promise<number> {
    const row = await db
      .selectFrom('notification_channels')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();
    return Number(row?.count ?? 0);
  }

  /**
   * Get all channels for an organization
   */
  async getChannels(
    organizationId: string,
    options?: { enabledOnly?: boolean; type?: NotificationChannelType }
  ): Promise<NotificationChannel[]> {
    let query = db
      .selectFrom('notification_channels')
      .selectAll()
      .where('organization_id', '=', organizationId)
      .orderBy('name', 'asc');

    if (options?.enabledOnly) {
      query = query.where('enabled', '=', true);
    }

    if (options?.type) {
      query = query.where('type', '=', options.type);
    }

    const rows = await query.execute();
    return rows.map((r) => this.mapChannel(r));
  }

  /**
   * Get a single channel by ID
   */
  async getChannel(id: string, organizationId: string): Promise<NotificationChannel | null> {
    const row = await db
      .selectFrom('notification_channels')
      .selectAll()
      .where('id', '=', id)
      .where('organization_id', '=', organizationId)
      .executeTakeFirst();

    return row ? this.mapChannel(row) : null;
  }

  /** Enabled channels of this organization among the given ids (foreign and unknown ids are dropped). */
  async getEnabledChannelsByIds(
    channelIds: string[],
    organizationId: string
  ): Promise<NotificationChannel[]> {
    const unique = [...new Set(channelIds)];
    if (unique.length === 0) return [];
    const rows = await db
      .selectFrom('notification_channels')
      .selectAll()
      .where('id', 'in', unique)
      .where('organization_id', '=', organizationId)
      .where('enabled', '=', true)
      .execute();
    return rows.map((r) => this.mapChannel(r));
  }

  /**
   * Rules (alert, sigma, monitor, error group) that carry their own enabled
   * destinations and therefore ignore the organization defaults.
   * Scoped on BOTH the channel and the rule table organization.
   */
  async getRoutingOverrides(organizationId: string): Promise<RoutingOverride[]> {
    type Row = {
      ruleId: string;
      ruleName: string;
      channelId: string;
      channelName: string;
      channelType: NotificationChannelType;
      channelConfig: unknown;
    };

    const toOverrides = (
      rows: Row[],
      eventType: NotificationEventType,
      kind: RoutingOverride['kind']
    ): RoutingOverride[] => {
      const byRule = new Map<string, RoutingOverride>();
      for (const row of rows) {
        let entry = byRule.get(row.ruleId);
        if (!entry) {
          entry = { eventType, kind, id: row.ruleId, name: row.ruleName, channels: [] };
          byRule.set(row.ruleId, entry);
        }
        entry.channels.push({
          id: row.channelId,
          name: row.channelName,
          type: getChannelDisplayType({ type: row.channelType, config: row.channelConfig }),
        });
      }
      return Array.from(byRule.values());
    };

    const errorsEnabled = await capabilities.has(organizationId, 'errors.enabled');

    const [alertRows, sigmaRows, monitorRows, errorRows] = await Promise.all([
      db
        .selectFrom('alert_rule_channels as rc')
        .innerJoin('notification_channels as nc', 'nc.id', 'rc.channel_id')
        .innerJoin('alert_rules as r', 'r.id', 'rc.alert_rule_id')
        .select([
          'r.id as ruleId',
          'r.name as ruleName',
          'nc.id as channelId',
          'nc.name as channelName',
          'nc.type as channelType',
          'nc.config as channelConfig',
        ])
        .where('nc.organization_id', '=', organizationId)
        .where('r.organization_id', '=', organizationId)
        .where('nc.enabled', '=', true)
        .orderBy('r.name', 'asc')
        .orderBy('r.id', 'asc')
        .limit(OVERRIDES_LIMIT)
        .execute(),
      db
        .selectFrom('sigma_rule_channels as rc')
        .innerJoin('notification_channels as nc', 'nc.id', 'rc.channel_id')
        .innerJoin('sigma_rules as r', 'r.id', 'rc.sigma_rule_id')
        .select([
          'r.id as ruleId',
          'r.title as ruleName',
          'nc.id as channelId',
          'nc.name as channelName',
          'nc.type as channelType',
          'nc.config as channelConfig',
        ])
        .where('nc.organization_id', '=', organizationId)
        .where('r.organization_id', '=', organizationId)
        .where('nc.enabled', '=', true)
        .orderBy('r.title', 'asc')
        .orderBy('r.id', 'asc')
        .limit(OVERRIDES_LIMIT)
        .execute(),
      db
        .selectFrom('monitor_channels as rc')
        .innerJoin('notification_channels as nc', 'nc.id', 'rc.channel_id')
        .innerJoin('monitors as r', 'r.id', 'rc.monitor_id')
        .select([
          'r.id as ruleId',
          'r.name as ruleName',
          'nc.id as channelId',
          'nc.name as channelName',
          'nc.type as channelType',
          'nc.config as channelConfig',
        ])
        .where('nc.organization_id', '=', organizationId)
        .where('r.organization_id', '=', organizationId)
        .where('nc.enabled', '=', true)
        .orderBy('r.name', 'asc')
        .orderBy('r.id', 'asc')
        .limit(OVERRIDES_LIMIT)
        .execute(),
      db
        .selectFrom('error_group_channels as rc')
        .innerJoin('notification_channels as nc', 'nc.id', 'rc.channel_id')
        .innerJoin('error_groups as r', 'r.id', 'rc.error_group_id')
        .select([
          'r.id as ruleId',
          'r.exception_type as ruleName',
          'r.exception_message as ruleMessage',
          'nc.id as channelId',
          'nc.name as channelName',
          'nc.type as channelType',
          'nc.config as channelConfig',
        ])
        .where('nc.organization_id', '=', organizationId)
        .where('r.organization_id', '=', organizationId)
        .where('nc.enabled', '=', true)
        .orderBy('r.exception_type', 'asc')
        .orderBy('r.id', 'asc')
        .limit(errorsEnabled ? OVERRIDES_LIMIT : 0) // no error groups listed while the switch is off
        .execute(),
    ]);

    const errorMapped: Row[] = errorRows.map((r) => ({
      ...r,
      ruleName: r.ruleMessage
        ? `${r.ruleName}: ${r.ruleMessage}`.slice(0, 120)
        : r.ruleName,
    }));

    return [
      ...toOverrides(alertRows as Row[], 'alert', 'alert_rule'),
      ...toOverrides(await this.withTunedChannels(organizationId, sigmaRows as Row[]), 'sigma', 'sigma_rule'),
      ...toOverrides(monitorRows as Row[], 'monitoring', 'monitor'),
      ...toOverrides(errorMapped, 'error', 'error_group'),
    ].slice(0, OVERRIDES_LIMIT);
  }

  /** Sigma rules whose channels are tuned by an override list those instead. */
  private async withTunedChannels<R extends { ruleId: string }>(organizationId: string, rows: R[]): Promise<R[]> {
    const tuned = await db
      .selectFrom('sigma_rule_overrides as o')
      .innerJoin('sigma_rules as r', 'r.id', 'o.sigma_rule_id')
      .select(['r.id as ruleId', 'r.title as ruleName', 'o.channel_ids'])
      .where('o.organization_id', '=', organizationId)
      .where('r.organization_id', '=', organizationId)
      .where('o.channel_ids', 'is not', null)
      .execute();
    if (tuned.length === 0) return rows;
    const channels = await db
      .selectFrom('notification_channels')
      .select(['id', 'name', 'type', 'config'])
      .where('organization_id', '=', organizationId)
      .where('enabled', '=', true)
      .execute();
    const byId = new Map(channels.map((c) => [c.id, c]));
    const replaced = new Set(tuned.map((t) => t.ruleId));
    const own = tuned.flatMap((t) =>
      t.channel_ids!.flatMap((id) => {
        const c = byId.get(id);
        return c
          ? [{ ruleId: t.ruleId, ruleName: t.ruleName, channelId: c.id, channelName: c.name, channelType: c.type, channelConfig: c.config }]
          : [];
      })
    );
    return [...rows.filter((r) => !replaced.has(r.ruleId)), ...(own as unknown as R[])];
  }

  /**
   * Update a channel. The row is locked from the read to the write: the config
   * is built from the stored one (kept secrets, late encryption), so a change
   * saved in between would otherwise be undone.
   */
  async updateChannel(
    id: string,
    organizationId: string,
    input: UpdateNotificationChannelInput
  ): Promise<NotificationChannel> {
    return db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('notification_channels')
        .selectAll()
        .where('id', '=', id)
        .where('organization_id', '=', organizationId)
        .forUpdate()
        .executeTakeFirst();
      if (!row) {
        throw new Error('Destination not found');
      }

      const updateData: Record<string, unknown> = {
        updated_at: new Date(),
      };

      const config = this.updatedConfig(this.mapChannel(row), input.config);
      // Written only when it changes: a rename must not rewrite the secrets.
      if (config !== undefined) updateData.config = config;
      if (input.name !== undefined) updateData.name = input.name;
      if (input.description !== undefined) updateData.description = input.description;
      if (input.enabled !== undefined) updateData.enabled = input.enabled;

      const channel = await trx
        .updateTable('notification_channels')
        .set(updateData)
        .where('id', '=', id)
        .where('organization_id', '=', organizationId)
        .returningAll()
        .executeTakeFirstOrThrow();

      return this.mapChannel(channel);
    });
  }

  /** The config an update has to store, or undefined to leave the stored one. */
  private updatedConfig(
    existing: NotificationChannel,
    incoming: ChannelConfig | undefined
  ): ChannelConfig | undefined {
    const context = { organizationId: existing.organizationId, rowId: existing.id };
    let config: ChannelConfig | undefined;
    // Keep stored secrets the caller did not retype, then validate the merged result.
    if (incoming) {
      config = this.mergeConfig(existing, incoming);

      let plain: ChannelConfig = config;
      if (isMessagingType(existing.type)) {
        const opened = openConfig(existing.type, config, context);
        if (!opened.ok) {
          throw new Error(`Invalid configuration: ${RECONNECT_MESSAGE}`);
        }
        plain = opened.config;
      }

      const provider = this.providers.get(existing.type);
      if (!provider || !provider.validateConfig(plain)) {
        throw new Error(`Invalid configuration for ${existing.type} destination`);
      }
    }
    if (!isMessagingType(existing.type)) return config;

    // Secrets saved without a key are encrypted by the first save that has one.
    const sealed = sealConfig(existing.type, config ?? existing.config, context);
    return config || JSON.stringify(sealed) !== JSON.stringify(existing.config) ? sealed : undefined;
  }

  /**
   * Delete a channel
   */
  async deleteChannel(id: string, organizationId: string): Promise<boolean> {
    return db.transaction().execute(async (trx) => {
      const result = await trx
        .deleteFrom('notification_channels')
        .where('id', '=', id)
        .where('organization_id', '=', organizationId)
        .executeTakeFirst();
      if ((result.numDeletedRows ?? 0n) === 0n) return false;

      // Lists of ids have no foreign key: a dead id left in one would keep a
      // detector from being saved again.
      for (const [table, column] of CHANNEL_ID_LISTS) {
        await sql`
          UPDATE ${sql.table(table)} SET ${sql.ref(column)} = array_remove(${sql.ref(column)}, ${id}::uuid)
          WHERE organization_id = ${organizationId} AND ${id}::uuid = ANY(${sql.ref(column)})
        `.execute(trx);
      }
      await trx.deleteFrom('system_settings').where('key', '=', CHANNEL_EMAIL_PREFIX + id).execute();
      return true;
    });
  }

  /**
   * Test a channel by sending a test notification
   */
  async testChannel(id: string, organizationId: string): Promise<DeliveryResult> {
    const channel = await this.getChannel(id, organizationId);
    if (!channel) {
      throw new Error('Destination not found');
    }

    const provider = this.providers.get(channel.type);
    if (!provider) {
      throw new Error(`Provider not found for type: ${channel.type}`);
    }

    return this.testStored(provider, channel.type, channel.config, organizationId, id);
  }

  /**
   * Test a destination configuration that is not saved yet. With channelId the
   * stored config of that channel (same organization) supplies any secret the
   * caller left blank, so edit-mode tests work. Nothing is persisted.
   */
  async testUnsaved(
    organizationId: string,
    type: NotificationChannelType,
    config: ChannelConfig,
    channelId?: string
  ): Promise<DeliveryResult> {
    const provider = this.providers.get(type);
    if (!provider) {
      throw new Error(`Unsupported destination type: ${type}`);
    }

    let effective = config;
    if (channelId) {
      const existing = await this.getChannel(channelId, organizationId);
      if (!existing) {
        throw new Error('Destination not found');
      }
      if (existing.type !== type) {
        throw new Error(`Invalid configuration for ${type} destination`);
      }
      effective = this.mergeConfig(existing, config);
    } else if (isMessagingType(type)) {
      effective = cleanConfig(type, config) as unknown as ChannelConfig;
    }

    return this.testStored(provider, type, effective, organizationId, channelId, true);
  }

  private mergeConfig(existing: NotificationChannel, incoming: ChannelConfig): ChannelConfig {
    return isMessagingType(existing.type)
      ? (mergeMessagingConfig(existing.type, existing.config, incoming) as unknown as ChannelConfig)
      : mergeConfigSecrets(existing.config, incoming);
  }

  /** Test a config that may hold stored secrets: they are opened first. */
  private async testStored(
    provider: NotificationProvider,
    type: NotificationChannelType,
    config: ChannelConfig,
    organizationId: string,
    channelId: string | undefined,
    validate = false
  ): Promise<DeliveryResult> {
    let plain = config;
    if (channelId && isMessagingType(type)) {
      const opened = openConfig(type, config, { organizationId, rowId: channelId });
      if (!opened.ok) return { success: false, error: RECONNECT_MESSAGE };
      plain = opened.config;
    }
    if (validate && !provider.validateConfig(plain)) {
      throw new Error(`Invalid configuration for ${type} destination`);
    }
    return provider.test(plain, organizationId);
  }

  // ============================================================================
  // CHANNEL ASSOCIATIONS (ALERT RULES)
  // ============================================================================

  /**
   * Set channels for an alert rule (replaces existing)
   */
  async setAlertRuleChannels(
    alertRuleId: string,
    channelIds: string[],
    organizationId: string
  ): Promise<void> {
    if (channelIds.length > 0 && !(await this.channelsBelongToOrg(channelIds, organizationId))) {
      throw new Error('One or more destinations do not belong to this organization');
    }
    await db.transaction().execute(async (trx) => {
      // Delete existing associations
      await trx
        .deleteFrom('alert_rule_channels')
        .where('alert_rule_id', '=', alertRuleId)
        .execute();

      // Insert new associations
      if (channelIds.length > 0) {
        await trx
          .insertInto('alert_rule_channels')
          .values(
            channelIds.map((channelId) => ({
              alert_rule_id: alertRuleId,
              channel_id: channelId,
            }))
          )
          .execute();
      }
    });
  }

  /**
   * Get channels for an alert rule
   */
  async getAlertRuleChannels(
    alertRuleId: string,
    organizationId?: string
  ): Promise<NotificationChannel[]> {
    let query = db
      .selectFrom('alert_rule_channels')
      .innerJoin(
        'notification_channels',
        'notification_channels.id',
        'alert_rule_channels.channel_id'
      )
      .selectAll('notification_channels')
      .where('alert_rule_channels.alert_rule_id', '=', alertRuleId)
      .where('notification_channels.enabled', '=', true);

    // Optional org scoping: defense in depth for tenant-facing callers.
    if (organizationId) {
      query = query.where('notification_channels.organization_id', '=', organizationId);
    }

    const rows = await query.execute();

    return rows.map((r) => this.mapChannel(r));
  }

  /**
   * Channels linked to each of several alert rules in one query, scoped to the
   * organization. Disabled channels are included (the caller sees the flag).
   */
  async getChannelsForAlertRules(
    alertRuleIds: string[],
    organizationId: string
  ): Promise<Map<string, NotificationChannel[]>> {
    const byRule = new Map<string, NotificationChannel[]>();
    if (alertRuleIds.length === 0) return byRule;
    const rows = await db
      .selectFrom('alert_rule_channels')
      .innerJoin(
        'notification_channels',
        'notification_channels.id',
        'alert_rule_channels.channel_id'
      )
      .selectAll('notification_channels')
      .select('alert_rule_channels.alert_rule_id as linked_rule_id')
      .where('alert_rule_channels.alert_rule_id', 'in', alertRuleIds)
      .where('notification_channels.organization_id', '=', organizationId)
      .orderBy('notification_channels.name', 'asc')
      .execute();
    for (const { linked_rule_id, ...row } of rows) {
      const list = byRule.get(linked_rule_id) ?? [];
      list.push(this.mapChannel(row as never));
      byRule.set(linked_rule_id, list);
    }
    return byRule;
  }

  /** Organization that owns an alert rule, or null if the rule does not exist. */
  async getAlertRuleOrganizationId(alertRuleId: string): Promise<string | null> {
    const row = await db
      .selectFrom('alert_rules')
      .select('organization_id')
      .where('id', '=', alertRuleId)
      .executeTakeFirst();
    return row?.organization_id ?? null;
  }

  // ============================================================================
  // CHANNEL ASSOCIATIONS (SIGMA RULES)
  // ============================================================================

  /**
   * Set channels for a sigma rule (replaces existing)
   */
  async setSigmaRuleChannels(
    sigmaRuleId: string,
    channelIds: string[],
    organizationId: string
  ): Promise<void> {
    if (channelIds.length > 0 && !(await this.channelsBelongToOrg(channelIds, organizationId))) {
      throw new Error('One or more destinations do not belong to this organization');
    }
    await db.transaction().execute(async (trx) => {
      await trx
        .deleteFrom('sigma_rule_channels')
        .where('sigma_rule_id', '=', sigmaRuleId)
        .execute();

      if (channelIds.length > 0) {
        await trx
          .insertInto('sigma_rule_channels')
          .values(
            channelIds.map((channelId) => ({
              sigma_rule_id: sigmaRuleId,
              channel_id: channelId,
            }))
          )
          .execute();
      }
    });
  }

  /**
   * The channels a sigma rule notifies: the ones tuned on it, if any, else its
   * own.
   */
  async getSigmaRuleChannels(
    sigmaRuleId: string,
    organizationId?: string
  ): Promise<NotificationChannel[]> {
    const override = await db
      .selectFrom('sigma_rule_overrides')
      .select(['channel_ids', 'organization_id'])
      .where('sigma_rule_id', '=', sigmaRuleId)
      .executeTakeFirst();
    if (override?.channel_ids) {
      if (organizationId && override.organization_id !== organizationId) return [];
      if (override.channel_ids.length === 0) return [];
      const rows = await db
        .selectFrom('notification_channels')
        .selectAll()
        .where('organization_id', '=', override.organization_id)
        .where('id', 'in', override.channel_ids)
        .where('enabled', '=', true)
        .execute();
      return rows.map((r) => this.mapChannel(r));
    }

    let query = db
      .selectFrom('sigma_rule_channels')
      .innerJoin(
        'notification_channels',
        'notification_channels.id',
        'sigma_rule_channels.channel_id'
      )
      .selectAll('notification_channels')
      .where('sigma_rule_channels.sigma_rule_id', '=', sigmaRuleId)
      .where('notification_channels.enabled', '=', true);

    // Optional org scoping: defense in depth for tenant-facing callers.
    if (organizationId) {
      query = query.where('notification_channels.organization_id', '=', organizationId);
    }

    const rows = await query.execute();

    return rows.map((r) => this.mapChannel(r));
  }

  /** Organization that owns a sigma rule, or null if the rule does not exist. */
  async getSigmaRuleOrganizationId(sigmaRuleId: string): Promise<string | null> {
    const row = await db
      .selectFrom('sigma_rules')
      .select('organization_id')
      .where('id', '=', sigmaRuleId)
      .executeTakeFirst();
    return row?.organization_id ?? null;
  }

  // ============================================================================
  // CHANNEL ASSOCIATIONS (MONITORS)
  // ============================================================================

  /**
   * Set channels for a monitor (replaces existing)
   */
  async setMonitorChannels(
    monitorId: string,
    channelIds: string[],
    organizationId: string
  ): Promise<void> {
    if (channelIds.length > 0 && !(await this.channelsBelongToOrg(channelIds, organizationId))) {
      throw new Error('One or more destinations do not belong to this organization');
    }
    await db.transaction().execute(async (trx) => {
      await trx
        .deleteFrom('monitor_channels')
        .where('monitor_id', '=', monitorId)
        .execute();

      if (channelIds.length > 0) {
        await trx
          .insertInto('monitor_channels')
          .values(
            channelIds.map((channelId) => ({
              monitor_id: monitorId,
              channel_id: channelId,
            }))
          )
          .execute();
      }
    });
  }

  /**
   * Get channels for a monitor
   */
  async getMonitorChannels(monitorId: string): Promise<NotificationChannel[]> {
    const rows = await db
      .selectFrom('monitor_channels')
      .innerJoin(
        'notification_channels',
        'notification_channels.id',
        'monitor_channels.channel_id'
      )
      .selectAll('notification_channels')
      .where('monitor_channels.monitor_id', '=', monitorId)
      .where('notification_channels.enabled', '=', true)
      .execute();

    return rows.map((r) => this.mapChannel(r));
  }

  // ============================================================================
  // CHANNEL ASSOCIATIONS (INCIDENTS)
  // ============================================================================

  /**
   * Set channels for an incident (replaces existing)
   */
  async setIncidentChannels(incidentId: string, channelIds: string[]): Promise<void> {
    await db.transaction().execute(async (trx) => {
      await trx
        .deleteFrom('incident_channels')
        .where('incident_id', '=', incidentId)
        .execute();

      if (channelIds.length > 0) {
        await trx
          .insertInto('incident_channels')
          .values(
            channelIds.map((channelId) => ({
              incident_id: incidentId,
              channel_id: channelId,
            }))
          )
          .execute();
      }
    });
  }

  /**
   * Get channels for an incident
   */
  async getIncidentChannels(incidentId: string): Promise<NotificationChannel[]> {
    const rows = await db
      .selectFrom('incident_channels')
      .innerJoin(
        'notification_channels',
        'notification_channels.id',
        'incident_channels.channel_id'
      )
      .selectAll('notification_channels')
      .where('incident_channels.incident_id', '=', incidentId)
      .where('notification_channels.enabled', '=', true)
      .execute();

    return rows.map((r) => this.mapChannel(r));
  }

  // ============================================================================
  // CHANNEL ASSOCIATIONS (ERROR GROUPS)
  // ============================================================================

  /**
   * Set channels for an error group (replaces existing)
   */
  async setErrorGroupChannels(errorGroupId: string, channelIds: string[]): Promise<void> {
    await db.transaction().execute(async (trx) => {
      await trx
        .deleteFrom('error_group_channels')
        .where('error_group_id', '=', errorGroupId)
        .execute();

      if (channelIds.length > 0) {
        await trx
          .insertInto('error_group_channels')
          .values(
            channelIds.map((channelId) => ({
              error_group_id: errorGroupId,
              channel_id: channelId,
            }))
          )
          .execute();
      }
    });
  }

  /**
   * Get channels for an error group
   */
  async getErrorGroupChannels(errorGroupId: string): Promise<NotificationChannel[]> {
    const rows = await db
      .selectFrom('error_group_channels')
      .innerJoin(
        'notification_channels',
        'notification_channels.id',
        'error_group_channels.channel_id'
      )
      .selectAll('notification_channels')
      .where('error_group_channels.error_group_id', '=', errorGroupId)
      .where('notification_channels.enabled', '=', true)
      .execute();

    return rows.map((r) => this.mapChannel(r));
  }

  // ============================================================================
  // ORGANIZATION DEFAULTS
  // ============================================================================

  /**
   * Set default channels for an event type in an organization
   */
  /** True if every channel id belongs to the given organization. */
  async channelsBelongToOrg(channelIds: string[], organizationId: string): Promise<boolean> {
    const unique = [...new Set(channelIds)];
    if (unique.length === 0) return true;
    const rows = await db
      .selectFrom('notification_channels')
      .select('id')
      .where('id', 'in', unique)
      .where('organization_id', '=', organizationId)
      .execute();
    return rows.length === unique.length;
  }

  async setOrganizationDefaults(
    organizationId: string,
    eventType: NotificationEventType,
    channelIds: string[]
  ): Promise<void> {
    await db.transaction().execute(async (trx) => {
      await trx
        .deleteFrom('organization_default_channels')
        .where('organization_id', '=', organizationId)
        .where('event_type', '=', eventType)
        .execute();

      if (channelIds.length > 0) {
        await trx
          .insertInto('organization_default_channels')
          .values(
            channelIds.map((channelId) => ({
              organization_id: organizationId,
              event_type: eventType,
              channel_id: channelId,
            }))
          )
          .execute();
      }
    });
  }

  /**
   * Get default channels for an event type in an organization
   */
  async getOrganizationDefaults(
    organizationId: string,
    eventType: NotificationEventType
  ): Promise<NotificationChannel[]> {
    const rows = await db
      .selectFrom('organization_default_channels')
      .innerJoin(
        'notification_channels',
        'notification_channels.id',
        'organization_default_channels.channel_id'
      )
      .selectAll('notification_channels')
      .where('organization_default_channels.organization_id', '=', organizationId)
      .where('organization_default_channels.event_type', '=', eventType)
      .where('notification_channels.enabled', '=', true)
      .execute();

    return rows.map((r) => this.mapChannel(r));
  }

  /**
   * Get all organization defaults (all event types)
   */
  async getAllOrganizationDefaults(
    organizationId: string
  ): Promise<Record<NotificationEventType, NotificationChannel[]>> {
    const rows = await db
      .selectFrom('organization_default_channels')
      .innerJoin(
        'notification_channels',
        'notification_channels.id',
        'organization_default_channels.channel_id'
      )
      .select([
        'organization_default_channels.event_type',
        'notification_channels.id',
        'notification_channels.organization_id',
        'notification_channels.name',
        'notification_channels.type',
        'notification_channels.enabled',
        'notification_channels.config',
        'notification_channels.description',
        'notification_channels.created_by',
        'notification_channels.created_at',
        'notification_channels.updated_at',
      ])
      .where('organization_default_channels.organization_id', '=', organizationId)
      .where('notification_channels.enabled', '=', true)
      .execute();

    const result: Record<NotificationEventType, NotificationChannel[]> = {
      alert: [],
      sigma: [],
      incident: [],
      error: [],
      monitoring: [],
      project_health: [],
      hardware: [],
    };

    for (const row of rows) {
      const eventType = row.event_type as NotificationEventType;
      result[eventType].push(this.mapChannel(row));
    }

    return result;
  }

  // ============================================================================
  // NOTIFICATION DELIVERY
  // ============================================================================

  /**
   * Send notification to multiple channels
   */
  async sendToChannels(
    channelIds: string[],
    organizationId: string,
    context: NotificationContext
  ): Promise<Map<string, DeliveryResult>> {
    const results = new Map<string, DeliveryResult>();

    if (channelIds.length === 0) {
      return results;
    }

    // Fetch all channels
    const channels = await db
      .selectFrom('notification_channels')
      .selectAll()
      .where('id', 'in', channelIds)
      .where('organization_id', '=', organizationId)
      .where('enabled', '=', true)
      .execute();

    // Send to each channel in parallel
    const promises = channels.map(async (channel) => {
      const provider = this.providers.get(channel.type);
      if (!provider) {
        results.set(channel.id, {
          success: false,
          error: `Provider not found: ${channel.type}`,
        });
        return;
      }

      try {
        const opened = openConfig(channel.type, channel.config as ChannelConfig, {
          organizationId,
          rowId: channel.id,
        });
        if (!opened.ok) {
          results.set(channel.id, { success: false, error: RECONNECT_MESSAGE });
          return;
        }
        const result = await provider.send({ ...context, channelId: channel.id }, opened.config);
        results.set(channel.id, result);
      } catch (error) {
        results.set(channel.id, {
          success: false,
          error: error instanceof Error ? error.message : 'Unknown error',
        });
      }
    });

    await Promise.all(promises);
    return results;
  }

  /**
   * Send notification to channels associated with an alert rule
   */
  async sendToAlertRuleChannels(
    alertRuleId: string,
    organizationId: string,
    context: NotificationContext
  ): Promise<Map<string, DeliveryResult>> {
    const channels = await this.getAlertRuleChannels(alertRuleId);
    const channelIds = channels.map((c) => c.id);
    return this.sendToChannels(channelIds, organizationId, context);
  }

  /**
   * Send notification to channels associated with a sigma rule
   */
  async sendToSigmaRuleChannels(
    sigmaRuleId: string,
    organizationId: string,
    context: NotificationContext
  ): Promise<Map<string, DeliveryResult>> {
    const channels = await this.getSigmaRuleChannels(sigmaRuleId);
    const channelIds = channels.map((c) => c.id);
    return this.sendToChannels(channelIds, organizationId, context);
  }

  /**
   * Send notification to organization default channels for an event type
   */
  async sendToOrganizationDefaults(
    organizationId: string,
    eventType: NotificationEventType,
    context: NotificationContext
  ): Promise<Map<string, DeliveryResult>> {
    const channels = await this.getOrganizationDefaults(organizationId, eventType);
    const channelIds = channels.map((c) => c.id);
    return this.sendToChannels(channelIds, organizationId, context);
  }

  // ============================================================================
  // HELPERS
  // ============================================================================

  private mapChannel(row: any): NotificationChannel {
    return {
      id: row.id,
      organizationId: row.organization_id,
      name: row.name,
      type: row.type,
      enabled: row.enabled,
      config: row.config,
      description: row.description,
      createdBy: row.created_by,
      createdAt: new Date(row.created_at),
      updatedAt: new Date(row.updated_at),
    };
  }
}

export const notificationChannelsService = new NotificationChannelsService();
