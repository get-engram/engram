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

-- Serializes admin steps for one organization, including across isolates.
-- Never expire a lock behind the back of a slow copy or cleanup request.
CREATE TABLE org_move_commands (
  organization_id TEXT PRIMARY KEY,
  token TEXT NOT NULL,
  operation TEXT NOT NULL,
  started_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- A message edit or delete can change shared object storage before its D1
-- transaction. Pause and write admission must be mutually exclusive.
CREATE TABLE org_move_writers (
  organization_id TEXT NOT NULL,
  token TEXT NOT NULL,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (organization_id, token)
);
