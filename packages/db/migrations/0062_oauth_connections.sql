-- engram#871: tell an app that missed an answer from a stolen token.
--
-- An app renews its sign-in by trading its refresh token for a new pair, and
-- the old token is marked as replaced. When the answer is lost on the way,
-- the app still holds the old token and sends it again. These columns let us
-- see that nobody ever used the new pair, instead of taking the app for a
-- thief and ending its connection.

-- Which connection a token belongs to: every token that comes from one
-- approval has the same value. NULL for tokens issued before this; they get
-- one when they are next presented.
ALTER TABLE oauth_refresh_tokens ADD COLUMN connection_id TEXT;

-- 0 until the refresh token, or the access token issued with it, is first
-- presented; then 1. NULL for tokens issued before this.
ALTER TABLE oauth_refresh_tokens ADD COLUMN used INTEGER;

-- The refresh token an access token was issued with.
ALTER TABLE oauth_access_tokens ADD COLUMN refresh_hash TEXT;
