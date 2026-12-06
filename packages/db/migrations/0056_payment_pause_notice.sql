-- When the "your plan is paused" email went out for the current pause
-- (engram#831), so each pause is announced once, by the webhook or, when
-- the webhook never announced it, by the Stripe reconcile.
ALTER TABLE organizations ADD COLUMN payment_pause_notified_at TEXT;
