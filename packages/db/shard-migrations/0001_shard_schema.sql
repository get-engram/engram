-- engram#394: the schema of a shard, a database that holds some
-- organizations' data while their accounts stay in the main database.
--
-- The eight per-organization tables, with the columns and indexes they
-- have in the main database after migrations/0057. What differs: no
-- foreign key to organizations, whose rows are not here (D1 always
-- enforces foreign keys). An account deleted in the main database
-- therefore leaves its rows here until the purge deletes them
-- (deleteOrgDataRows). The keys between these tables stay, so deleting a
-- conversation still removes its messages, chunks, revisions, kept text
-- and vault entries.
--
-- A later main migration that changes one of these tables needs a shard
-- migration too; shard-schema.d1.test.ts fails until it has one.

CREATE TABLE conversations (
  id TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  title TEXT,
  agent_id TEXT,
  tags TEXT NOT NULL DEFAULT '[]',
  metadata TEXT NOT NULL DEFAULT '{}',
  message_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  import_fingerprint TEXT,
  seat_id TEXT,
  visibility TEXT NOT NULL DEFAULT 'shared'
);
CREATE INDEX idx_conversations_agent ON conversations(organization_id, agent_id);
CREATE INDEX idx_conversations_created ON conversations(organization_id, created_at DESC);
CREATE INDEX idx_conversations_org ON conversations(organization_id);
CREATE INDEX idx_conversations_org_fingerprint ON conversations(organization_id, import_fingerprint);
CREATE INDEX idx_conversations_org_visibility ON conversations(organization_id, visibility);
CREATE INDEX idx_conversations_updated ON conversations(organization_id, updated_at DESC);

CREATE TABLE messages (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system', 'tool')),
  content TEXT NOT NULL,
  tool_call_id TEXT,
  tool_name TEXT,
  sequence INTEGER NOT NULL,
  metadata TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  content_encoding TEXT,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
);
CREATE INDEX idx_messages_conv_seq ON messages(conversation_id, sequence);
CREATE INDEX idx_messages_created ON messages(created_at);
CREATE INDEX idx_messages_org ON messages(organization_id);

CREATE TABLE conversation_chunks (
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  chunk_text TEXT NOT NULL,
  start_sequence INTEGER NOT NULL,
  end_sequence INTEGER NOT NULL,
  vectorize_id TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  chunk_summary TEXT,
  fts_rowid INTEGER,
  chunk_encoding TEXT,
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
);
CREATE INDEX idx_chunks_conv ON conversation_chunks(conversation_id);
CREATE INDEX idx_chunks_fts_rowid ON conversation_chunks(fts_rowid);
CREATE INDEX idx_chunks_org ON conversation_chunks(organization_id);
CREATE INDEX idx_chunks_org_conv ON conversation_chunks(organization_id, conversation_id);
CREATE INDEX idx_chunks_vectorize ON conversation_chunks(vectorize_id);

CREATE VIRTUAL TABLE chunks_fts_v2 USING fts5(
  chunk_text,
  org,
  content='',
  contentless_delete=1
);

CREATE TABLE conversation_tags (
  conversation_id TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  tag TEXT NOT NULL,
  PRIMARY KEY (conversation_id, tag)
);
CREATE INDEX idx_conversation_tags_org_tag ON conversation_tags (organization_id, tag);

CREATE TABLE message_revisions (
  id               TEXT PRIMARY KEY,
  message_id       TEXT NOT NULL,
  conversation_id  TEXT NOT NULL,
  organization_id  TEXT NOT NULL,
  revision         INTEGER NOT NULL,
  content          TEXT NOT NULL,
  content_encoding TEXT,
  replaced_at      TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
);
CREATE INDEX idx_message_revisions_conv ON message_revisions(conversation_id);
CREATE UNIQUE INDEX idx_message_revisions_msg_rev ON message_revisions(message_id, revision);
CREATE INDEX idx_message_revisions_org ON message_revisions(organization_id);

CREATE TABLE reindex_kept (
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
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
);
CREATE INDEX idx_reindex_kept_conv ON reindex_kept(conversation_id);
CREATE INDEX idx_reindex_kept_open ON reindex_kept(organization_id, resolved_at, conversation_id);

CREATE TABLE secrets_vault (
  id              TEXT PRIMARY KEY,
  organization_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  message_id      TEXT,
  secret_type     TEXT NOT NULL,
  encrypted_value TEXT NOT NULL,
  iv              TEXT NOT NULL,
  expires_at      TEXT,
  created_at      TEXT NOT NULL DEFAULT (datetime('now')),
  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
);
CREATE INDEX idx_vault_expires ON secrets_vault(expires_at) WHERE expires_at IS NOT NULL;
CREATE INDEX idx_vault_org_conv ON secrets_vault(organization_id, conversation_id);
