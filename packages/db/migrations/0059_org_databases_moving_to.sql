-- engram#394 step 4: the two ends of a move.
--
-- moving_to: while state is 'moving', the database the rows are copied
-- into; `binding` still names the one they are read from, so every step of
-- the move (apps/mcp-server/src/services/org-move.ts) agrees on both.
-- NULL whenever state is 'live'.
--
-- moved_from: after a move finishes, the database the old copy stays in,
-- unread, for a week as the way back; updated_at says when the move
-- finished. NULL once that copy is dropped, or when nothing was moved.
ALTER TABLE org_databases ADD COLUMN moving_to TEXT
  CHECK (moving_to IS NULL OR moving_to = 'DB' OR moving_to GLOB 'SHARD_[A-Z0-9]*');
ALTER TABLE org_databases ADD COLUMN moved_from TEXT
  CHECK (moved_from IS NULL OR moved_from = 'DB' OR moved_from GLOB 'SHARD_[A-Z0-9]*');
