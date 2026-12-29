CREATE TABLE student_partners (
  code TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL UNIQUE REFERENCES organizations(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  channel TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','disabled')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE TABLE student_commissions (
  session_id TEXT PRIMARY KEY,
  buyer_id TEXT NOT NULL UNIQUE REFERENCES organizations(id) ON DELETE CASCADE,
  code TEXT NOT NULL REFERENCES student_partners(code),
  cents INTEGER NOT NULL CHECK(cents > 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','paid','rejected')),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  reviewed_at TEXT
);
CREATE INDEX student_commissions_partner ON student_commissions(code,status);
