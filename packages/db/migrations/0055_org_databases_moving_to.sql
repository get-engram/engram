-- engram#394 step 4: where an organization in state 'moving' is going.
-- While it moves, `binding` still names the database its rows are read
-- from; `moving_to` names the one they are copied into, so every step of
-- the move (apps/mcp-server/src/services/org-move.ts) agrees on it.
-- NULL whenever state is 'live'.
ALTER TABLE org_databases ADD COLUMN moving_to TEXT
  CHECK (moving_to IS NULL OR moving_to = 'DB' OR moving_to GLOB 'SHARD_[A-Z0-9]*');
