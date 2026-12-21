-- Webhook deliveries that retry (engram#895).
--
-- A delivery is recorded before the write that caused it returns, then sent;
-- one that fails is tried again on a schedule by the two-minute cron.
--
--   next_attempt_at  when the delivery is next due ('YYYY-MM-DD HH:MM:SS',
--                    UTC, like every other time here). NULL once it is
--                    finished: delivered, or given up on.
--   last_error       why the last attempt failed, in a few words ("HTTP 503",
--                    "timed out after 10 s"). Never the receiver's response.
--
-- Rows written before this migration were single attempts that were never
-- retried; they keep next_attempt_at NULL and read as finished.
ALTER TABLE webhook_deliveries ADD COLUMN next_attempt_at TEXT;
ALTER TABLE webhook_deliveries ADD COLUMN last_error TEXT;

-- The retry sweep reads only deliveries still due, oldest first.
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_due
  ON webhook_deliveries(next_attempt_at)
  WHERE next_attempt_at IS NOT NULL;

-- An endpoint's delivery log, newest first.
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_endpoint_created
  ON webhook_deliveries(webhook_endpoint_id, created_at);

-- The nightly prune of finished deliveries past the log window.
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_created
  ON webhook_deliveries(created_at);
