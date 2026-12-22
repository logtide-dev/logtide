-- Indexes for the notification bell, the "All notifications" page and the last
-- delivery of each destination. Additive only.

-- The page lists a user's notifications, newest first.
CREATE INDEX IF NOT EXISTS idx_notifications_user_created
  ON notifications (user_id, created_at DESC);

-- Every open tab asks for the unread count and the newest unread one.
CREATE INDEX IF NOT EXISTS idx_notifications_user_unread
  ON notifications (user_id, created_at DESC) WHERE read = false;

-- Deliveries of one destination, newest first.
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_channel
  ON webhook_deliveries (organization_id, (metadata->>'channelId'), updated_at DESC);
