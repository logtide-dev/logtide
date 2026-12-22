-- Indexes for the notification bell, the "All notifications" page and the last
-- delivery of each destination. Additive only.

-- The page lists a user's notifications, newest first.
CREATE INDEX IF NOT EXISTS idx_notifications_user_created
  ON notifications (user_id, created_at DESC);

-- Every open tab asks for the unread count and the newest unread one.
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread
  ON notifications (user_id, created_at DESC) WHERE read = false;

-- Last success and last error of a destination, without reading its whole history.
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_channel_delivered
  ON webhook_deliveries (organization_id, (metadata->>'channelId'), updated_at DESC)
  WHERE status = 'delivered';

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_channel_failed
  ON webhook_deliveries (organization_id, (metadata->>'channelId'), updated_at DESC)
  WHERE status <> 'delivered' AND last_error IS NOT NULL;

-- The delivery log filtered by destination, and whether a newer message exists
-- for an on-call alert.
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_channel_created
  ON webhook_deliveries (organization_id, (metadata->>'channelId'), created_at DESC);
