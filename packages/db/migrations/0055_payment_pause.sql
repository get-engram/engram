-- A paid plan paused because its renewal payment failed (engram#831).
-- The org reads tier = 'free' while paused; payment_paused_tier is the plan
-- it comes back to when Stripe reports the subscription active again.
ALTER TABLE organizations ADD COLUMN payment_paused_tier TEXT;
ALTER TABLE organizations ADD COLUMN payment_paused_at TEXT;
