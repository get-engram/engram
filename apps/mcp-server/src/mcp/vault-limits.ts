/**
 * Ceilings on the Vault tools' short text inputs. Every one of them is
 * written to the database, and names and entry ids to the audit log as
 * well, so none may be unbounded. All sit far above what a shipped client
 * sends: the SDK's entry ids are 25 characters, its IVs 16 (12 bytes in
 * base64) and its secret types at most 17, and vault_set has always refused
 * a name over 255.
 */
export const VAULT_NAME_MAX = 255;
export const VAULT_IV_MAX = 64;
export const VAULT_SECRET_TYPE_MAX = 255;

/**
 * id, iv and secret_type of an entry sent with append_messages. resolve_vault
 * leaves a longer id out of its lookup instead of refusing it: append_messages
 * cannot have stored an entry under one.
 */
export const VAULT_ENTRY_FIELD_MAX = 64;
