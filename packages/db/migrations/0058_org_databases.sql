-- engram#394: which database holds an organization's conversations,
-- messages and search data. No row means the main database (DB), which is
-- every organization until one is moved. Read only when a shard is bound
-- (apps/mcp-server/src/services/shards.ts).
--
-- state 'moving' pauses the organization's reads and writes while its rows
-- are copied: requests get a retryable 503 instead of a half-moved account.
CREATE TABLE IF NOT EXISTS org_databases (
  organization_id TEXT PRIMARY KEY,
  binding         TEXT NOT NULL CHECK (binding = 'DB' OR binding GLOB 'SHARD_[A-Z0-9]*'),
  state           TEXT NOT NULL DEFAULT 'live' CHECK (state IN ('live', 'moving')),
  updated_at      TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (organization_id) REFERENCES organizations(id) ON DELETE CASCADE
);
