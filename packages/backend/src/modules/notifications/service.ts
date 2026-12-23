import { sql } from 'kysely';
import { db } from '../../database/connection.js';

export interface Notification {
  id: string;
  userId: string;
  type: 'alert' | 'system' | 'organization_invite' | 'project_update' | 'monitoring' | 'project_health' | 'hardware';
  title: string;
  message: string;
  read: boolean;
  organizationId: string | null;
  projectId: string | null;
  metadata: any;
  createdAt: Date;
}

export interface CreateNotificationInput {
  userId: string;
  type: Notification['type'];
  title: string;
  message: string;
  organizationId?: string;
  projectId?: string;
  metadata?: any;
}

export const NOTIFICATION_TYPES = [
  'alert',
  'system',
  'organization_invite',
  'project_update',
  'monitoring',
  'project_health',
  'hardware',
] as const;

export interface NotificationFilters {
  organizationId?: string;
  type?: Notification['type'];
}

/** Act only on what existed when the list was read. */
export interface NotificationsSeen extends NotificationFilters {
  before?: Date;
}

export interface NotificationDeletion extends NotificationsSeen {
  unreadOnly?: boolean;
}

/** Stored with microseconds, sent back with milliseconds. */
const justAfter = (before: Date) => new Date(before.getTime() + 1);

/**
 * What a user may still see: nothing from an organization they are no longer in,
 * except being told so, and invitations, which precede membership.
 */
function visibleTo(userId: string) {
  return sql<boolean>`(
    notifications.organization_id IS NULL
    OR notifications.organization_id IN (
      SELECT m.organization_id FROM organization_members m WHERE m.user_id = ${userId}
    )
    OR notifications.type = 'organization_invite'
    OR notifications.metadata->>'kind' = 'membership_removed'
    -- Removal notices written before they were marked.
    OR (notifications.type = 'system' AND notifications.title LIKE 'Removed from %')
  )`;
}

/** The bell stops counting here: it only shows "99+" beyond. */
const UNREAD_COUNT_CAP = 100;

export class NotificationsService {
  /**
   * What the bell of an open tab asks for, cheaply: how many are unread and
   * which is the newest, so the list is reloaded only when something changed.
   */
  async getSummary(userId: string): Promise<{ unreadCount: number; latestUnreadId: string | null }> {
    const unread = db
      .selectFrom('notifications')
      .where('user_id', '=', userId)
      .where('read', '=', false)
      .where(visibleTo(userId))
      .orderBy('created_at', 'desc');

    const [count, latest] = await Promise.all([
      db
        .selectFrom(unread.select('id').limit(UNREAD_COUNT_CAP).as('unread'))
        .select(({ fn }) => fn.countAll<number>().as('count'))
        .executeTakeFirst(),
      unread.select('id').limit(1).executeTakeFirst(),
    ]);

    return { unreadCount: Number(count?.count ?? 0), latestUnreadId: latest?.id ?? null };
  }

  /**
   * Create a new notification
   */
  async createNotification(input: CreateNotificationInput): Promise<Notification> {
    const notification = await db
      .insertInto('notifications')
      .values({
        user_id: input.userId,
        type: input.type,
        title: input.title,
        message: input.message,
        organization_id: input.organizationId,
        project_id: input.projectId,
        metadata: input.metadata ?? null,
      })
      .returning([
        'id',
        'user_id',
        'type',
        'title',
        'message',
        'read',
        'organization_id',
        'project_id',
        'metadata',
        'created_at',
      ])
      .executeTakeFirstOrThrow();

    return this.mapNotification(notification);
  }

  /**
   * Get all notifications for a user
   */
  async getUserNotifications(
    userId: string,
    options?: NotificationFilters & {
      unreadOnly?: boolean;
      limit?: number;
      offset?: number;
    }
  ): Promise<{
    notifications: Notification[];
    total: number;
    /** Unread among those the organization and type filters match. */
    matchingUnread: number;
    /** Unread in all, as the bell shows. */
    unreadCount: number;
    newest: string | null;
  }> {
    let query = db
      .selectFrom('notifications')
      .leftJoin('organizations', 'notifications.organization_id', 'organizations.id')
      .leftJoin('projects', (join) =>
        join
          .onRef('projects.id', '=', 'notifications.project_id')
          .onRef('projects.organization_id', '=', 'notifications.organization_id')
      )
      .select([
        'notifications.id',
        'notifications.user_id',
        'notifications.type',
        'notifications.title',
        'notifications.message',
        'notifications.read',
        'notifications.organization_id',
        'notifications.project_id',
        'notifications.metadata',
        'notifications.created_at',
        'organizations.name as organization_name',
        'organizations.slug as organization_slug',
        'projects.name as project_name',
      ])
      .where('notifications.user_id', '=', userId)
      .where(visibleTo(userId))
      .orderBy('notifications.created_at', 'desc');

    // Total of what the filters match; the unread count stays the bell's.
    let countQuery = db
      .selectFrom('notifications')
      .select(({ fn }) => [
        fn.count<number>('id').as('count'),
        fn.count<number>('id').filterWhere('read', '=', false).as('unread'),
        fn.max('created_at').as('newest'),
      ])
      .where('user_id', '=', userId)
      .where(visibleTo(userId));

    if (options?.organizationId) {
      query = query.where('notifications.organization_id', '=', options.organizationId);
      countQuery = countQuery.where('organization_id', '=', options.organizationId);
    }
    if (options?.type) {
      query = query.where('notifications.type', '=', options.type);
      countQuery = countQuery.where('type', '=', options.type);
    }
    if (options?.unreadOnly) {
      query = query.where('notifications.read', '=', false);
      countQuery = countQuery.where('read', '=', false);
    }

    // tenant-scope-ok: the user's own notifications, over every organization they are a member of
    const unreadCountQuery = db
      .selectFrom('notifications')
      .select(({ fn }) => fn.count<number>('id').as('count'))
      .where('user_id', '=', userId)
      .where('read', '=', false)
      .where(visibleTo(userId));

    const [countResult, unreadCountResult, notifications] = await Promise.all([
      countQuery.executeTakeFirst(),
      unreadCountQuery.executeTakeFirst(),
      query
        .limit(options?.limit ?? 50)
        .offset(options?.offset ?? 0)
        .execute(),
    ]);

    return {
      notifications: notifications.map((n) => this.mapNotificationWithDetails(n)),
      total: Number(countResult?.count ?? 0),
      matchingUnread: Number(countResult?.unread ?? 0),
      unreadCount: Number(unreadCountResult?.count ?? 0),
      // To be sent back with "delete all".
      newest: countResult?.newest ? new Date(countResult.newest).toISOString() : null,
    };
  }

  /**
   * Mark notification as read
   */
  async markAsRead(notificationId: string, userId: string): Promise<void> {
    await db
      .updateTable('notifications')
      .set({ read: true })
      .where('id', '=', notificationId)
      .where('user_id', '=', userId)
      .execute();
  }

  /**
   * Mark several of the user's notifications as read or unread
   */
  async markMany(userId: string, ids: string[], read: boolean): Promise<void> {
    // tenant-scope-ok: only the user's own notifications, whatever ids are sent
    await db.updateTable('notifications').set({ read }).where('user_id', '=', userId).where('id', 'in', ids).execute();
  }

  /**
   * Mark a user's notifications as read: all of them, or those the filters match
   */
  async markAllAsRead(userId: string, filters: NotificationsSeen = {}): Promise<void> {
    // tenant-scope-ok: only the user's own notifications, in all organizations unless one is given
    let query = db.updateTable('notifications').set({ read: true }).where('user_id', '=', userId).where('read', '=', false);
    if (filters.organizationId) query = query.where('organization_id', '=', filters.organizationId);
    if (filters.type) query = query.where('type', '=', filters.type);
    if (filters.before) query = query.where('created_at', '<', justAfter(filters.before));
    await query.execute();
  }

  /**
   * Delete a notification
   */
  async deleteNotification(notificationId: string, userId: string): Promise<void> {
    await db
      .deleteFrom('notifications')
      .where('id', '=', notificationId)
      .where('user_id', '=', userId)
      .execute();
  }

  /**
   * Delete several of the user's notifications
   */
  async deleteMany(userId: string, ids: string[]): Promise<void> {
    // tenant-scope-ok: only the user's own notifications, whatever ids are sent
    await db.deleteFrom('notifications').where('user_id', '=', userId).where('id', 'in', ids).execute();
  }

  /**
   * Delete a user's notifications: all of them, or those the filters match
   */
  async deleteAllNotifications(userId: string, filters: NotificationDeletion = {}): Promise<number> {
    // tenant-scope-ok: only the user's own notifications, in all organizations unless one is given
    let query = db.deleteFrom('notifications').where('user_id', '=', userId);
    if (filters.organizationId) query = query.where('organization_id', '=', filters.organizationId);
    if (filters.type) query = query.where('type', '=', filters.type);
    if (filters.unreadOnly) query = query.where('read', '=', false);
    if (filters.before) query = query.where('created_at', '<', justAfter(filters.before));
    const result = await query.executeTakeFirst();

    return Number(result.numDeletedRows || 0);
  }

  /**
   * Delete old read notifications (cleanup job)
   */
  async cleanupOldNotifications(daysOld: number = 30): Promise<number> {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - daysOld);

    const result = await db
      .deleteFrom('notifications')
      .where('read', '=', true)
      .where('created_at', '<', cutoffDate)
      .executeTakeFirst();

    return Number(result.numDeletedRows || 0);
  }

  private mapNotification(row: any): Notification {
    return {
      id: row.id,
      userId: row.user_id,
      type: row.type,
      title: row.title,
      message: row.message,
      read: row.read,
      organizationId: row.organization_id,
      projectId: row.project_id,
      metadata: row.metadata,
      createdAt: new Date(row.created_at),
    };
  }

  private mapNotificationWithDetails(row: any): any {
    const notification = this.mapNotification(row);
    return {
      ...notification,
      organizationName: row.organization_name,
      organizationSlug: row.organization_slug,
      projectName: row.project_name,
    };
  }
}

export const notificationsService = new NotificationsService();
