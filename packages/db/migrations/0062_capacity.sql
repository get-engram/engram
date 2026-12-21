-- A plan variant belongs to one subscription. Never carry a larger allowance
-- through cancellation, a payment pause or a replacement subscription.
ALTER TABLE organizations ADD COLUMN capacity_plan TEXT;
CREATE TRIGGER clear_capacity AFTER UPDATE OF tier,stripe_subscription_id ON organizations
WHEN NEW.tier <> 'pro' OR OLD.stripe_subscription_id IS NOT NEW.stripe_subscription_id
BEGIN
 UPDATE organizations SET capacity_plan=NULL WHERE id=NEW.id;
END;

ALTER TABLE usage ADD COLUMN import_credit INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage ADD COLUMN embedding_chars INTEGER NOT NULL DEFAULT 0;
ALTER TABLE usage ADD COLUMN embedding_vectors INTEGER NOT NULL DEFAULT 0;
CREATE TABLE import_purchases (
 payment_id TEXT PRIMARY KEY,
 organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
 period TEXT NOT NULL,
 messages INTEGER NOT NULL CHECK(messages>0),
 cents INTEGER NOT NULL,
 refunded INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX purchases_by_account ON import_purchases(organization_id,period);
CREATE TRIGGER grant_import AFTER INSERT ON import_purchases WHEN NEW.refunded=0
BEGIN
 INSERT INTO usage(id,organization_id,period,import_credit)
 VALUES ('usg_'||lower(hex(randomblob(16))),NEW.organization_id,NEW.period,NEW.messages)
 ON CONFLICT(organization_id,period) DO UPDATE SET import_credit=import_credit+NEW.messages;
END;
CREATE TRIGGER reverse_import AFTER UPDATE OF refunded ON import_purchases
WHEN OLD.refunded=0 AND NEW.refunded=1
BEGIN
 UPDATE usage SET import_credit=import_credit-NEW.messages
 WHERE organization_id=NEW.organization_id AND period=NEW.period;
END;
