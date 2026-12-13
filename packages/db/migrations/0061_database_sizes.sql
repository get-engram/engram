-- How full each D1 database is (engram#862).
--
-- D1 allows 10 GB per database and does not raise it, and a database that
-- reaches the limit refuses every write. The job that runs every ten
-- minutes reads the size of each database the worker binds
-- (apps/mcp-server/src/services/storage-watch.ts). Both tables are kept
-- here for all of them; a shard has neither.
--
-- binding is the name the worker binds a database by: 'DB' for this one,
-- 'SHARD_A' and so on for the others.

-- One reading per database per UTC hour, the first of that hour, kept for
-- 60 days. The change over a day and over a week is measured against these.
-- hour is the start of the hour, as datetime() writes it:
-- '2026-01-31 14:00:00'.
CREATE TABLE database_sizes (
  binding TEXT NOT NULL,
  hour TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  PRIMARY KEY (binding, hour)
);

-- The highest level, in percent of the limit, already emailed about each
-- database. The row is written before the email goes out and is the claim
-- on it, so two runs of the job at once send one. It is put back as it was
-- when the email could not be sent, and removed once the database is well
-- below the first level, so a later rise is emailed again.
CREATE TABLE database_size_alerts (
  binding TEXT PRIMARY KEY,
  percent INTEGER NOT NULL,
  sent_at TEXT NOT NULL
);
