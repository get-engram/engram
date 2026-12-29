ALTER TABLE student_partners ADD COLUMN connect_account TEXT;
CREATE UNIQUE INDEX partner_connect_account ON student_partners(connect_account);
