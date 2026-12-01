-- Held-back reindexes, kept until they are applied (engram#575).
--
-- An edit or delete re-chunks the window it sits in. When a body in that
-- window can be neither read nor rebuilt, the reindex is held back and the
-- window's old chunks stay, because they may be the last copy of that
-- message's words (engram#572). Until the window is reindexed its search is
-- stale: an edit's new wording is not found, and a deleted message's text
-- still is.
--
-- Each one was recorded only in the audit log, which keeps 90 days. This
-- table keeps them until POST /admin/reindex-kept applies the reindex
-- (resolved_at set), so none ages out unapplied.
--
-- `sequence` and `role` are the edited or deleted message's: a deleted
-- message has no row left to read them from, and the re-apply needs both to
-- line the kept chunk text up against the messages it was cut from. The
-- deleted message's words are never stored here.
CREATE TABLE IF NOT EXISTS reindex_kept (
  id               TEXT PRIMARY KEY,
  organization_id  TEXT NOT NULL,
  conversation_id  TEXT NOT NULL,
  trigger          TEXT NOT NULL CHECK (trigger IN ('edit', 'delete')),
  message_id       TEXT NOT NULL,
  sequence         INTEGER NOT NULL,
  role             TEXT NOT NULL,
  unreadable       TEXT NOT NULL,
  kept_chunks      TEXT NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (datetime('now')),
  resolved_at      TEXT,
  resolution       TEXT,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
);

-- The admin route's walk over what is still held back, and the merge's move
-- (conversation first, engram#559).
CREATE INDEX IF NOT EXISTS idx_reindex_kept_open
  ON reindex_kept(organization_id, resolved_at, conversation_id);
CREATE INDEX IF NOT EXISTS idx_reindex_kept_conv
  ON reindex_kept(conversation_id);
