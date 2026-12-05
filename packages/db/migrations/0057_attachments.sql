-- Images and files kept byte for byte on paid plans (engram#829).
--
-- The bytes live in the CONTENT bucket at `attachments/<id>`; this table is
-- only what is known about them. The message keeps its note, with the id
-- added, so search, export and a free-plan reader still see what was there.
--
-- message_id is filled in when a message naming the attachment is stored.
-- One left empty for a day was uploaded and never used, and the nightly
-- sweep removes it.
--
-- No foreign keys on purpose: a cascade would drop these rows when the
-- conversation goes, and the row is the only record of its object's key.
-- Deletes remove the object first and the row after; the nightly sweep
-- finishes any row whose conversation is gone.
CREATE TABLE IF NOT EXISTS attachments (
  id               TEXT PRIMARY KEY,
  organization_id  TEXT NOT NULL,
  conversation_id  TEXT NOT NULL,
  message_id       TEXT,
  media_type       TEXT NOT NULL,
  filename         TEXT,
  size_bytes       INTEGER NOT NULL,
  sha256           TEXT NOT NULL,
  created_at       TEXT NOT NULL DEFAULT (datetime('now'))
);

-- A conversation's files, and the retry check (same bytes, same conversation).
CREATE INDEX IF NOT EXISTS idx_attachments_conv
  ON attachments(conversation_id, sha256);
-- A message's files, when the message is deleted.
CREATE INDEX IF NOT EXISTS idx_attachments_msg
  ON attachments(message_id);
-- An organization's total, and its purge.
CREATE INDEX IF NOT EXISTS idx_attachments_org
  ON attachments(organization_id, size_bytes);
-- The nightly sweep of uploads never used.
CREATE INDEX IF NOT EXISTS idx_attachments_unlinked
  ON attachments(created_at) WHERE message_id IS NULL;
