-- A moving account already has change triggers on all seven tables. Those
-- triggers run in the same statement as the write, including cascades and
-- changes of organization. Once sealed, a write to the old copy must fail
-- even if the caller resolved its database before the pause.
ALTER TABLE org_move_watch ADD COLUMN sealed INTEGER NOT NULL DEFAULT 0 CHECK (sealed IN (0, 1));

CREATE TRIGGER org_move_sealed BEFORE INSERT ON org_move_changes
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = NEW.organization_id AND sealed = 1)
BEGIN
  SELECT RAISE(ABORT, 'ENGRAM_MOVE_SEALED');
END;

-- A cascade must check every account, so the org-first vault index cannot
-- serve a lookup by conversation alone.
CREATE INDEX IF NOT EXISTS idx_vault_conv ON secrets_vault(conversation_id);
