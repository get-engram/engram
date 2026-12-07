-- engram#394: moving an organization while it stays online.
--
-- A move first copies an organization's rows while it keeps working, then
-- pauses it briefly and copies only what changed in the meantime. These
-- triggers record what changed: while an organization is in
-- org_move_watch, every insert, update and delete of one of its rows in a
-- moved table adds the row's key to org_move_changes. For
-- conversation_tags the key is the conversation, whose tags are copied
-- whole. The move removes both when it finishes or is abandoned; for any
-- other organization the triggers only look the organization up in an
-- empty or one-row table.
--
-- The same file is a shard migration, so a shard can be a move's source.

CREATE TABLE org_move_watch (
  organization_id TEXT PRIMARY KEY,
  started_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE org_move_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  organization_id TEXT NOT NULL,
  table_name TEXT NOT NULL,
  row_key TEXT NOT NULL
);
CREATE INDEX idx_org_move_changes_org ON org_move_changes(organization_id, seq);

CREATE TRIGGER org_move_conversations_ins AFTER INSERT ON conversations
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = NEW.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key) VALUES (NEW.organization_id, 'conversations', NEW.id);
END;

CREATE TRIGGER org_move_conversations_upd AFTER UPDATE ON conversations
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = NEW.organization_id) OR EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = OLD.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key)
    SELECT w.organization_id, 'conversations', k.row_key
      FROM org_move_watch w, (SELECT OLD.id AS row_key UNION SELECT NEW.id) k
     WHERE w.organization_id IN (OLD.organization_id, NEW.organization_id);
END;

CREATE TRIGGER org_move_conversations_del AFTER DELETE ON conversations
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = OLD.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key) VALUES (OLD.organization_id, 'conversations', OLD.id);
END;

CREATE TRIGGER org_move_messages_ins AFTER INSERT ON messages
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = NEW.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key) VALUES (NEW.organization_id, 'messages', NEW.id);
END;

CREATE TRIGGER org_move_messages_upd AFTER UPDATE ON messages
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = NEW.organization_id) OR EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = OLD.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key)
    SELECT w.organization_id, 'messages', k.row_key
      FROM org_move_watch w, (SELECT OLD.id AS row_key UNION SELECT NEW.id) k
     WHERE w.organization_id IN (OLD.organization_id, NEW.organization_id);
END;

CREATE TRIGGER org_move_messages_del AFTER DELETE ON messages
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = OLD.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key) VALUES (OLD.organization_id, 'messages', OLD.id);
END;

CREATE TRIGGER org_move_conversation_chunks_ins AFTER INSERT ON conversation_chunks
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = NEW.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key) VALUES (NEW.organization_id, 'conversation_chunks', NEW.id);
END;

CREATE TRIGGER org_move_conversation_chunks_upd AFTER UPDATE ON conversation_chunks
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = NEW.organization_id) OR EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = OLD.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key)
    SELECT w.organization_id, 'conversation_chunks', k.row_key
      FROM org_move_watch w, (SELECT OLD.id AS row_key UNION SELECT NEW.id) k
     WHERE w.organization_id IN (OLD.organization_id, NEW.organization_id);
END;

CREATE TRIGGER org_move_conversation_chunks_del AFTER DELETE ON conversation_chunks
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = OLD.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key) VALUES (OLD.organization_id, 'conversation_chunks', OLD.id);
END;

CREATE TRIGGER org_move_conversation_tags_ins AFTER INSERT ON conversation_tags
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = NEW.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key) VALUES (NEW.organization_id, 'conversation_tags', NEW.conversation_id);
END;

CREATE TRIGGER org_move_conversation_tags_upd AFTER UPDATE ON conversation_tags
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = NEW.organization_id) OR EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = OLD.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key)
    SELECT w.organization_id, 'conversation_tags', k.row_key
      FROM org_move_watch w, (SELECT OLD.conversation_id AS row_key UNION SELECT NEW.conversation_id) k
     WHERE w.organization_id IN (OLD.organization_id, NEW.organization_id);
END;

CREATE TRIGGER org_move_conversation_tags_del AFTER DELETE ON conversation_tags
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = OLD.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key) VALUES (OLD.organization_id, 'conversation_tags', OLD.conversation_id);
END;

CREATE TRIGGER org_move_message_revisions_ins AFTER INSERT ON message_revisions
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = NEW.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key) VALUES (NEW.organization_id, 'message_revisions', NEW.id);
END;

CREATE TRIGGER org_move_message_revisions_upd AFTER UPDATE ON message_revisions
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = NEW.organization_id) OR EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = OLD.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key)
    SELECT w.organization_id, 'message_revisions', k.row_key
      FROM org_move_watch w, (SELECT OLD.id AS row_key UNION SELECT NEW.id) k
     WHERE w.organization_id IN (OLD.organization_id, NEW.organization_id);
END;

CREATE TRIGGER org_move_message_revisions_del AFTER DELETE ON message_revisions
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = OLD.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key) VALUES (OLD.organization_id, 'message_revisions', OLD.id);
END;

CREATE TRIGGER org_move_reindex_kept_ins AFTER INSERT ON reindex_kept
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = NEW.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key) VALUES (NEW.organization_id, 'reindex_kept', NEW.id);
END;

CREATE TRIGGER org_move_reindex_kept_upd AFTER UPDATE ON reindex_kept
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = NEW.organization_id) OR EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = OLD.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key)
    SELECT w.organization_id, 'reindex_kept', k.row_key
      FROM org_move_watch w, (SELECT OLD.id AS row_key UNION SELECT NEW.id) k
     WHERE w.organization_id IN (OLD.organization_id, NEW.organization_id);
END;

CREATE TRIGGER org_move_reindex_kept_del AFTER DELETE ON reindex_kept
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = OLD.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key) VALUES (OLD.organization_id, 'reindex_kept', OLD.id);
END;

CREATE TRIGGER org_move_secrets_vault_ins AFTER INSERT ON secrets_vault
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = NEW.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key) VALUES (NEW.organization_id, 'secrets_vault', NEW.id);
END;

CREATE TRIGGER org_move_secrets_vault_upd AFTER UPDATE ON secrets_vault
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = NEW.organization_id) OR EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = OLD.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key)
    SELECT w.organization_id, 'secrets_vault', k.row_key
      FROM org_move_watch w, (SELECT OLD.id AS row_key UNION SELECT NEW.id) k
     WHERE w.organization_id IN (OLD.organization_id, NEW.organization_id);
END;

CREATE TRIGGER org_move_secrets_vault_del AFTER DELETE ON secrets_vault
WHEN EXISTS (SELECT 1 FROM org_move_watch WHERE organization_id = OLD.organization_id)
BEGIN
  INSERT INTO org_move_changes (organization_id, table_name, row_key) VALUES (OLD.organization_id, 'secrets_vault', OLD.id);
END;
