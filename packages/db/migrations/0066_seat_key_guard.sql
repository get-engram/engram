-- A key made for a Team seat can never act as the organization's owner
-- (engram#898).
--
-- 0012 declared api_keys.seat_id REFERENCES seats(id) ON DELETE SET NULL.
-- Deleting a seat therefore blanks its keys' seat, and a key with no seat is
-- the owner's. Anything that deleted a seat while one of its keys was live
-- turned that key into an owner key: removing a member while they minted a
-- key, cancelling an invite while it was being accepted, and any rebuild of
-- the seats table, whose DROP TABLE runs an implicit DELETE that fires the
-- SET NULL but no triggers.
--
-- Additive only:
--   api_keys.minted_seat_id
--       the seat a key was made for. Backfilled here, set by the two
--       remember triggers when a write gives a key a seat without naming
--       one, and write-once (api_keys_minted_seat_fixed).
--   seats_revoke_keys_before_delete
--       deleting a seat revokes its live keys inside the same statement.
--   api_keys_live_seat_guard
--       a live key's seat never changes. Blanking it (by DELETE, DROP
--       TABLE, a rebuild or an UPDATE), moving it to another seat and
--       binding an owner key to a seat all abort with ENGRAM_LIVE_SEAT_KEY.
--       The one exception restores a blanked key to its minted seat.
-- The key lookup (getApiKeyWithOrg) separately refuses a key made for a seat
-- it no longer has, and a key whose seat is missing or in another org.
--
-- Never rebuild seats or api_keys except as below, in one migration listed
-- in the allowlist of apps/mcp-server/src/__tests__/migration-safety.test.ts,
-- which checks that it re-creates every trigger it drops.
--
-- Rebuilding seats, in one migration:
--   1. PRAGMA defer_foreign_keys = on, then DROP TRIGGER api_keys_live_seat_guard
--   2. create seats_new, copy every row, DROP TABLE seats (which also drops
--      seats_revoke_keys_before_delete and blanks every key's seat), rename
--      seats_new to seats and re-create its indexes
--   3. UPDATE api_keys SET seat_id = minted_seat_id WHERE seat_id IS NULL
--      AND minted_seat_id IS NOT NULL AND revoked_at IS NULL
--      AND minted_seat_id IN (SELECT id FROM seats)
--   4. re-create seats_revoke_keys_before_delete and api_keys_live_seat_guard
--
-- Rebuilding api_keys, in one migration:
--   1. PRAGMA defer_foreign_keys = on, then DROP TRIGGER
--      seats_revoke_keys_before_delete (without this the rename fails,
--      because that trigger names api_keys)
--   2. create api_keys_new with every column, minted_seat_id included, copy
--      every column, drop api_keys and rename api_keys_new to api_keys
--   3. re-create idx_api_keys_seat, idx_api_keys_hash, idx_api_keys_org and
--      all five triggers
ALTER TABLE api_keys ADD COLUMN minted_seat_id TEXT;

UPDATE api_keys SET minted_seat_id = seat_id WHERE seat_id IS NOT NULL;

CREATE TRIGGER IF NOT EXISTS api_keys_remember_seat_ins AFTER INSERT ON api_keys
WHEN NEW.seat_id IS NOT NULL AND NEW.minted_seat_id IS NULL
BEGIN
  UPDATE api_keys SET minted_seat_id = NEW.seat_id WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS api_keys_remember_seat_upd AFTER UPDATE OF seat_id ON api_keys
WHEN NEW.seat_id IS NOT NULL AND NEW.minted_seat_id IS NULL
BEGIN
  UPDATE api_keys SET minted_seat_id = NEW.seat_id WHERE id = NEW.id;
END;

CREATE TRIGGER IF NOT EXISTS seats_revoke_keys_before_delete BEFORE DELETE ON seats
BEGIN
  UPDATE api_keys SET revoked_at = datetime('now') WHERE seat_id = OLD.id AND revoked_at IS NULL;
END;

CREATE TRIGGER IF NOT EXISTS api_keys_live_seat_guard BEFORE UPDATE OF seat_id ON api_keys
WHEN OLD.revoked_at IS NULL AND NEW.seat_id IS NOT OLD.seat_id
  AND NOT (OLD.seat_id IS NULL AND NEW.seat_id IS OLD.minted_seat_id)
BEGIN
  SELECT RAISE(ABORT, 'ENGRAM_LIVE_SEAT_KEY');
END;

CREATE TRIGGER IF NOT EXISTS api_keys_minted_seat_fixed BEFORE UPDATE OF minted_seat_id ON api_keys
WHEN OLD.minted_seat_id IS NOT NULL AND NEW.minted_seat_id IS NOT OLD.minted_seat_id
BEGIN
  SELECT RAISE(ABORT, 'ENGRAM_MINTED_SEAT_FIXED');
END;
