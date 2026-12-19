-- Synthetic data only. No real personal information, not even in the seed.
CREATE ROLE helpdesk_reader LOGIN PASSWORD 'sample_reader_password';
ALTER ROLE helpdesk_reader SET default_transaction_read_only = on;
ALTER ROLE helpdesk_reader SET statement_timeout = '2000ms';

CREATE SCHEMA helpdesk;
REVOKE ALL ON SCHEMA helpdesk FROM PUBLIC;
CREATE TABLE helpdesk.employee_leave (
  employee_id text PRIMARY KEY CHECK (employee_id ~ '^E[0-9]{3}$'),
  annual_days_left smallint NOT NULL CHECK (annual_days_left >= 0),
  as_of date NOT NULL
);
INSERT INTO helpdesk.employee_leave VALUES
  ('E102', 7, '2026-12-15'),
  ('E205', 11, '2026-12-15');

-- Keep the scope in the DB too: even the MCP role cannot read the E205 row.
CREATE VIEW helpdesk.demo_self_leave WITH (security_barrier = true) AS
SELECT employee_id, annual_days_left, as_of FROM helpdesk.employee_leave WHERE employee_id = 'E102';
GRANT USAGE ON SCHEMA helpdesk TO helpdesk_reader;
GRANT SELECT ON helpdesk.demo_self_leave TO helpdesk_reader;
