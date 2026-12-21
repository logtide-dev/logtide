-- Telegram, Pushover, ntfy and Jira Service Management notification channels.
-- Their secrets live in config, encrypted when LOGTIDE_ENCRYPTION_KEY is set.
-- Additive, notification_channels is a small table.

ALTER TABLE notification_channels DROP CONSTRAINT IF EXISTS notification_channels_type_check;
ALTER TABLE notification_channels ADD CONSTRAINT notification_channels_type_check
  CHECK (type IN ('email', 'webhook', 'pagerduty', 'telegram', 'pushover', 'ntfy', 'jsm'));
