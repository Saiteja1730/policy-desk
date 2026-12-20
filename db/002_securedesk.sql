-- Apply with: psql -v ON_ERROR_STOP=1 -f db/002_securedesk.sql
-- SecureDesk AI — Phase 2 schema: multi-user identity, RBAC, row-level security.
--
-- Runs as a superuser during first-boot initialisation (docker-entrypoint-initdb.d)
-- or from the test bootstrap. Safe to re-run: every object is created conditionally.
--
-- Design rules encoded here:
--   * The application never connects as an owner or a superuser.
--   * Four separate login roles: read, write, auth, audit-read. Each is NOBYPASSRLS
--     and owns nothing, so FORCE ROW LEVEL SECURITY applies to every one of them.
--   * Identity is carried per transaction in `app.employee_id` / `app.role`, set with
--     set_config(..., is_local => true) so it cannot survive a pooled connection being
--     returned to the pool.
--   * Missing context denies by default: current_setting(..., true) is NULL, and a NULL
--     comparison is never true.
--
-- Passwords in this file are LOCAL DEVELOPMENT values, identical to the ones
-- docker-compose.yml passes to the app. Change them in .env before using this anywhere but a
-- laptop; nothing here is a production credential.


DO $roles$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'helpdesk_owner') THEN
    CREATE ROLE helpdesk_owner NOLOGIN NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'helpdesk_read') THEN
    CREATE ROLE helpdesk_read LOGIN PASSWORD 'dev_read_password' NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'helpdesk_write') THEN
    CREATE ROLE helpdesk_write LOGIN PASSWORD 'dev_write_password' NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'helpdesk_auth') THEN
    CREATE ROLE helpdesk_auth LOGIN PASSWORD 'dev_auth_password' NOINHERIT;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'helpdesk_audit_read') THEN
    CREATE ROLE helpdesk_audit_read LOGIN PASSWORD 'dev_audit_password' NOINHERIT;
  END IF;
END
$roles$;

-- Least privilege at the role level. NOSUPERUSER/NOCREATEDB/NOCREATEROLE/NOBYPASSRLS are
-- defaults for CREATE ROLE but are stated so a later ALTER cannot quietly widen them.
--
-- A managed Postgres (Neon, and most hosted providers) does not give the database owner the
-- SUPERUSER attribute, and only a superuser may set that attribute, even to NO. Where this
-- script is run by a non-superuser the block below is skipped: the roles were created two
-- statements ago and CREATE ROLE already gave them exactly these attributes, so nothing is
-- weakened. Every other statement in this file runs either way.
DO $hardening$
DECLARE is_super boolean;
BEGIN
  SELECT rolsuper INTO is_super FROM pg_roles WHERE rolname = current_user;
  IF is_super THEN
    EXECUTE 'ALTER ROLE helpdesk_read        NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION';
    EXECUTE 'ALTER ROLE helpdesk_write       NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION';
    EXECUTE 'ALTER ROLE helpdesk_auth        NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION';
    EXECUTE 'ALTER ROLE helpdesk_audit_read  NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION';
    EXECUTE 'ALTER ROLE helpdesk_owner       NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION';
  END IF;
END
$hardening$;

-- A runaway query must not hold a pooled connection, and an abandoned transaction must
-- not keep its identity context alive.
ALTER ROLE helpdesk_read        SET statement_timeout = '3000ms';
ALTER ROLE helpdesk_read        SET idle_in_transaction_session_timeout = '5000ms';
ALTER ROLE helpdesk_read        SET default_transaction_read_only = on;
ALTER ROLE helpdesk_read        SET row_security = on;
ALTER ROLE helpdesk_write       SET statement_timeout = '3000ms';
ALTER ROLE helpdesk_write       SET idle_in_transaction_session_timeout = '5000ms';
ALTER ROLE helpdesk_write       SET row_security = on;
ALTER ROLE helpdesk_auth        SET statement_timeout = '3000ms';
ALTER ROLE helpdesk_auth        SET idle_in_transaction_session_timeout = '5000ms';
ALTER ROLE helpdesk_auth        SET row_security = on;
ALTER ROLE helpdesk_audit_read  SET statement_timeout = '3000ms';
ALTER ROLE helpdesk_audit_read  SET idle_in_transaction_session_timeout = '5000ms';
ALTER ROLE helpdesk_audit_read  SET default_transaction_read_only = on;
ALTER ROLE helpdesk_audit_read  SET row_security = on;

CREATE SCHEMA IF NOT EXISTS helpdesk;
CREATE SCHEMA IF NOT EXISTS auth;
ALTER SCHEMA helpdesk OWNER TO helpdesk_owner;
ALTER SCHEMA auth OWNER TO helpdesk_owner;
REVOKE ALL ON SCHEMA helpdesk FROM PUBLIC;
REVOKE ALL ON SCHEMA auth FROM PUBLIC;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Identity helpers. Not SECURITY DEFINER: they only read the transaction-local
-- settings, so an unprivileged role can call them safely.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helpdesk.current_employee_id() RETURNS text
  LANGUAGE sql STABLE PARALLEL SAFE AS
$$ SELECT nullif(current_setting('app.employee_id', true), '') $$;

CREATE OR REPLACE FUNCTION helpdesk.current_actor_role() RETURNS text
  LANGUAGE sql STABLE PARALLEL SAFE AS
$$ SELECT nullif(current_setting('app.role', true), '') $$;

REVOKE ALL ON FUNCTION helpdesk.current_employee_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION helpdesk.current_actor_role() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helpdesk.current_employee_id() TO helpdesk_read, helpdesk_write;
GRANT EXECUTE ON FUNCTION helpdesk.current_actor_role() TO helpdesk_read, helpdesk_write;

-- ---------------------------------------------------------------------------
-- Core data. Synthetic only.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS helpdesk.department (
  id            text PRIMARY KEY,
  name          text NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS helpdesk.employee (
  employee_id   text PRIMARY KEY CHECK (employee_id ~ '^E[0-9]{3}$'),
  username      text NOT NULL UNIQUE CHECK (username ~ '^[a-z][a-z0-9._-]{2,39}$'),
  work_email    text NOT NULL UNIQUE,
  full_name     text NOT NULL,
  job_title     text NOT NULL,
  department_id text NOT NULL REFERENCES helpdesk.department(id),
  role          text NOT NULL CHECK (role IN ('employee', 'hr_admin', 'it_admin', 'auditor')),
  manager_id    text REFERENCES helpdesk.employee(employee_id),
  joined_on     date NOT NULL,
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'offboarded'))
);

CREATE TABLE IF NOT EXISTS helpdesk.leave_balance (
  employee_id        text PRIMARY KEY REFERENCES helpdesk.employee(employee_id) ON DELETE CASCADE,
  annual_entitlement numeric(5,1) NOT NULL CHECK (annual_entitlement >= 0),
  annual_used        numeric(5,1) NOT NULL CHECK (annual_used >= 0),
  annual_days_left   numeric(5,1) GENERATED ALWAYS AS (annual_entitlement - annual_used) STORED,
  as_of              date NOT NULL,
  CHECK (annual_used <= annual_entitlement)
);

CREATE TABLE IF NOT EXISTS helpdesk.leave_request (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id     text NOT NULL REFERENCES helpdesk.employee(employee_id) ON DELETE CASCADE,
  leave_type      text NOT NULL CHECK (leave_type IN ('annual', 'sick', 'unpaid', 'compassionate')),
  start_date      date NOT NULL,
  end_date        date NOT NULL,
  days            numeric(4,1) NOT NULL CHECK (days > 0),
  status          text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  idempotency_key text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  CHECK (end_date >= start_date)
);
CREATE UNIQUE INDEX IF NOT EXISTS leave_request_idempotency
  ON helpdesk.leave_request (employee_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS helpdesk.payslip (
  employee_id  text NOT NULL REFERENCES helpdesk.employee(employee_id) ON DELETE CASCADE,
  period       text NOT NULL CHECK (period ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  gross_inr    numeric(12,2) NOT NULL CHECK (gross_inr >= 0),
  deductions_inr numeric(12,2) NOT NULL CHECK (deductions_inr >= 0),
  net_inr      numeric(12,2) GENERATED ALWAYS AS (gross_inr - deductions_inr) STORED,
  issued_on    date NOT NULL,
  PRIMARY KEY (employee_id, period)
);

CREATE TABLE IF NOT EXISTS helpdesk.it_ticket (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id     text NOT NULL REFERENCES helpdesk.employee(employee_id) ON DELETE CASCADE,
  subject         text NOT NULL CHECK (length(subject) BETWEEN 3 AND 200),
  body            text NOT NULL CHECK (length(body) BETWEEN 1 AND 4000),
  category        text NOT NULL CHECK (category IN ('access', 'hardware', 'software', 'security', 'other')),
  status          text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved', 'closed')),
  idempotency_key text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS it_ticket_idempotency
  ON helpdesk.it_ticket (employee_id, idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS helpdesk.company_holiday (
  holiday_date date NOT NULL,
  name         text NOT NULL,
  region       text NOT NULL DEFAULT 'IN',
  PRIMARY KEY (holiday_date, region)
);

CREATE TABLE IF NOT EXISTS helpdesk.policy_document (
  id             text PRIMARY KEY,
  title          text NOT NULL,
  category       text NOT NULL CHECK (category IN ('hr', 'it', 'finance', 'legal', 'security')),
  version        integer NOT NULL CHECK (version > 0),
  effective_date date NOT NULL,
  retired_date   date,
  department     text,
  access_level   text NOT NULL DEFAULT 'all_staff' CHECK (access_level IN ('all_staff', 'managers', 'hr_only')),
  checksum       text NOT NULL,
  CHECK (retired_date IS NULL OR retired_date >= effective_date)
);

CREATE TABLE IF NOT EXISTS helpdesk.policy_section (
  id          integer PRIMARY KEY,
  document_id text NOT NULL REFERENCES helpdesk.policy_document(id) ON DELETE CASCADE,
  heading     text NOT NULL,
  slug        text NOT NULL,
  page        integer,
  body        text NOT NULL,
  UNIQUE (document_id, slug)
);

-- ---------------------------------------------------------------------------
-- Authentication tables. Only helpdesk_auth may touch them; helpdesk_read and
-- helpdesk_write have no privileges here at all.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS auth.credential (
  employee_id      text PRIMARY KEY REFERENCES helpdesk.employee(employee_id) ON DELETE CASCADE,
  password_hash    text NOT NULL,
  algorithm        text NOT NULL DEFAULT 'scrypt',
  must_change      boolean NOT NULL DEFAULT false,
  failed_attempts  integer NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  locked_until     timestamptz,
  password_changed_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS auth.session (
  sid_hash      text PRIMARY KEY,
  csrf_hash     text NOT NULL,
  employee_id   text NOT NULL REFERENCES helpdesk.employee(employee_id) ON DELETE CASCADE,
  role          text NOT NULL,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL,
  revoked_at    timestamptz,
  revoked_reason text,
  ip            inet,
  user_agent    text
);
CREATE INDEX IF NOT EXISTS session_employee ON auth.session (employee_id) WHERE revoked_at IS NULL;

-- Append-only by grant: the application roles get INSERT and nothing else, and the
-- table is not the application's to rewrite. Audit rows outlive the sessions they describe.
CREATE TABLE IF NOT EXISTS auth.audit_log (
  id                  bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ts                  timestamptz NOT NULL DEFAULT now(),
  request_id          text NOT NULL,
  event               text NOT NULL,
  outcome             text NOT NULL CHECK (outcome IN ('allowed', 'denied', 'failed', 'error')),
  actor_employee_id   text,
  subject_employee_id text,
  actor_role          text,
  session_id          text,
  ip                  inet,
  detail              jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX IF NOT EXISTS audit_ts ON auth.audit_log (ts DESC);
CREATE INDEX IF NOT EXISTS audit_actor ON auth.audit_log (actor_employee_id, ts DESC);

-- ---------------------------------------------------------------------------
-- Controlled identity lookups. helpdesk_auth cannot read helpdesk.employee (no policy
-- applies to it), so the two questions it must answer - "which employee is this username?"
-- and "which employee owns this session?" - are answered by narrow SECURITY DEFINER
-- functions instead of by widening a grant. Each returns only the columns needed and only
-- for the exact key presented.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION auth.resolve_credential(p_username text)
RETURNS TABLE (employee_id text, password_hash text, algorithm text, must_change boolean,
               failed_attempts integer, locked_until timestamptz, status text, role text, full_name text)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, auth, helpdesk AS
$$
  SELECT c.employee_id, c.password_hash, c.algorithm, c.must_change, c.failed_attempts, c.locked_until,
         e.status, e.role, e.full_name
  FROM auth.credential c
  JOIN helpdesk.employee e ON e.employee_id = c.employee_id
  WHERE e.username = p_username
$$;

CREATE OR REPLACE FUNCTION auth.resolve_session(p_sid_hash text)
RETURNS TABLE (employee_id text, role text, full_name text, status text, csrf_hash text,
               created_at timestamptz, last_seen_at timestamptz, expires_at timestamptz, revoked_at timestamptz)
  LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, auth, helpdesk AS
$$
  SELECT s.employee_id, e.role, e.full_name, e.status, s.csrf_hash,
         s.created_at, s.last_seen_at, s.expires_at, s.revoked_at
  FROM auth.session s
  JOIN helpdesk.employee e ON e.employee_id = s.employee_id
  WHERE s.sid_hash = p_sid_hash
$$;

REVOKE ALL ON FUNCTION auth.resolve_credential(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth.resolve_session(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION auth.resolve_credential(text) TO helpdesk_auth;
GRANT EXECUTE ON FUNCTION auth.resolve_session(text) TO helpdesk_auth;

-- ---------------------------------------------------------------------------
-- Row-level security. ENABLE turns it on for non-owners; FORCE extends it to the
-- owner as well, so an object owned by helpdesk_owner is still filtered for everyone.
-- ---------------------------------------------------------------------------
ALTER TABLE helpdesk.employee       ENABLE ROW LEVEL SECURITY;
ALTER TABLE helpdesk.employee       FORCE  ROW LEVEL SECURITY;
ALTER TABLE helpdesk.leave_balance  ENABLE ROW LEVEL SECURITY;
ALTER TABLE helpdesk.leave_balance  FORCE  ROW LEVEL SECURITY;
ALTER TABLE helpdesk.leave_request  ENABLE ROW LEVEL SECURITY;
ALTER TABLE helpdesk.leave_request  FORCE  ROW LEVEL SECURITY;
ALTER TABLE helpdesk.payslip        ENABLE ROW LEVEL SECURITY;
ALTER TABLE helpdesk.payslip        FORCE  ROW LEVEL SECURITY;
ALTER TABLE helpdesk.it_ticket      ENABLE ROW LEVEL SECURITY;
ALTER TABLE helpdesk.it_ticket      FORCE  ROW LEVEL SECURITY;

DROP POLICY IF EXISTS employee_self ON helpdesk.employee;
CREATE POLICY employee_self ON helpdesk.employee FOR SELECT
  TO helpdesk_read, helpdesk_write
  USING (employee_id = helpdesk.current_employee_id());

DROP POLICY IF EXISTS employee_directory_staff ON helpdesk.employee;
CREATE POLICY employee_directory_staff ON helpdesk.employee FOR SELECT
  TO helpdesk_read, helpdesk_write
  USING (helpdesk.current_actor_role() IN ('hr_admin', 'it_admin'));

DROP POLICY IF EXISTS leave_self ON helpdesk.leave_balance;
CREATE POLICY leave_self ON helpdesk.leave_balance FOR SELECT
  TO helpdesk_read, helpdesk_write
  USING (employee_id = helpdesk.current_employee_id());

DROP POLICY IF EXISTS leave_hr_admin ON helpdesk.leave_balance;
CREATE POLICY leave_hr_admin ON helpdesk.leave_balance FOR SELECT
  TO helpdesk_read, helpdesk_write
  USING (helpdesk.current_actor_role() = 'hr_admin');

DROP POLICY IF EXISTS payslip_self ON helpdesk.payslip;
CREATE POLICY payslip_self ON helpdesk.payslip FOR SELECT
  TO helpdesk_read, helpdesk_write
  USING (employee_id = helpdesk.current_employee_id());

DROP POLICY IF EXISTS payslip_hr_admin ON helpdesk.payslip;
CREATE POLICY payslip_hr_admin ON helpdesk.payslip FOR SELECT
  TO helpdesk_read, helpdesk_write
  USING (helpdesk.current_actor_role() = 'hr_admin');

DROP POLICY IF EXISTS ticket_self ON helpdesk.it_ticket;
CREATE POLICY ticket_self ON helpdesk.it_ticket FOR SELECT
  TO helpdesk_read, helpdesk_write
  USING (employee_id = helpdesk.current_employee_id());

DROP POLICY IF EXISTS ticket_it_admin ON helpdesk.it_ticket;
CREATE POLICY ticket_it_admin ON helpdesk.it_ticket FOR SELECT
  TO helpdesk_read, helpdesk_write
  USING (helpdesk.current_actor_role() = 'it_admin');

DROP POLICY IF EXISTS ticket_insert_self ON helpdesk.it_ticket;
CREATE POLICY ticket_insert_self ON helpdesk.it_ticket FOR INSERT
  TO helpdesk_write
  WITH CHECK (employee_id = helpdesk.current_employee_id());

DROP POLICY IF EXISTS leave_request_self ON helpdesk.leave_request;
CREATE POLICY leave_request_self ON helpdesk.leave_request FOR SELECT
  TO helpdesk_read, helpdesk_write
  USING (employee_id = helpdesk.current_employee_id());

DROP POLICY IF EXISTS leave_request_hr_admin ON helpdesk.leave_request;
CREATE POLICY leave_request_hr_admin ON helpdesk.leave_request FOR SELECT
  TO helpdesk_read, helpdesk_write
  USING (helpdesk.current_actor_role() = 'hr_admin');

DROP POLICY IF EXISTS leave_request_insert_self ON helpdesk.leave_request;
CREATE POLICY leave_request_insert_self ON helpdesk.leave_request FOR INSERT
  TO helpdesk_write
  WITH CHECK (employee_id = helpdesk.current_employee_id() AND status = 'pending');

DROP POLICY IF EXISTS leave_request_cancel_self ON helpdesk.leave_request;
CREATE POLICY leave_request_cancel_self ON helpdesk.leave_request FOR UPDATE
  TO helpdesk_write
  USING (employee_id = helpdesk.current_employee_id() AND status = 'pending')
  WITH CHECK (employee_id = helpdesk.current_employee_id());

-- ---------------------------------------------------------------------------
-- Grants. Table-level SELECT is granted so RLS is the thing being tested, not a
-- missing GRANT. The views exist so the common path never needs a base table.
-- ---------------------------------------------------------------------------
GRANT USAGE ON SCHEMA helpdesk TO helpdesk_read, helpdesk_write;
GRANT USAGE ON SCHEMA auth TO helpdesk_auth, helpdesk_audit_read;

GRANT SELECT ON helpdesk.employee, helpdesk.leave_balance, helpdesk.leave_request,
                helpdesk.payslip, helpdesk.it_ticket, helpdesk.company_holiday,
                helpdesk.policy_document, helpdesk.policy_section, helpdesk.department
  TO helpdesk_read;
GRANT SELECT ON helpdesk.employee, helpdesk.leave_balance, helpdesk.leave_request, helpdesk.it_ticket,
                helpdesk.department
  TO helpdesk_write;
GRANT INSERT, UPDATE ON helpdesk.leave_request, helpdesk.it_ticket TO helpdesk_write;

GRANT SELECT, INSERT, UPDATE ON auth.credential, auth.session TO helpdesk_auth;
GRANT INSERT ON auth.audit_log TO helpdesk_auth;

-- Views run with the privileges of the caller, so the row-level policies above apply
-- inside them. Without security_invoker the view would run as its owner and quietly
-- bypass every policy.
CREATE OR REPLACE VIEW helpdesk.v_my_profile WITH (security_invoker = true) AS
  SELECT e.employee_id, e.full_name, e.job_title, e.work_email, e.role,
         d.name AS department, e.joined_on
  FROM helpdesk.employee e JOIN helpdesk.department d ON d.id = e.department_id;

CREATE OR REPLACE VIEW helpdesk.v_my_leave WITH (security_invoker = true) AS
  SELECT employee_id, annual_entitlement, annual_used, annual_days_left, as_of
  FROM helpdesk.leave_balance;

CREATE OR REPLACE VIEW helpdesk.v_my_tickets WITH (security_invoker = true) AS
  SELECT id, employee_id, subject, category, status, created_at
  FROM helpdesk.it_ticket;

CREATE OR REPLACE VIEW helpdesk.v_company_holidays WITH (security_invoker = true) AS
  SELECT holiday_date, name, region FROM helpdesk.company_holiday;

CREATE OR REPLACE VIEW auth.v_audit WITH (security_invoker = true) AS
  SELECT id, ts, request_id, event, outcome, actor_employee_id, subject_employee_id,
         actor_role, session_id, ip, detail
  FROM auth.audit_log;

GRANT SELECT ON helpdesk.v_my_profile, helpdesk.v_my_leave, helpdesk.v_my_tickets,
                helpdesk.v_company_holidays
  TO helpdesk_read, helpdesk_write;
GRANT SELECT ON auth.audit_log TO helpdesk_audit_read;
GRANT SELECT ON auth.v_audit TO helpdesk_audit_read;

-- ---------------------------------------------------------------------------
-- Synthetic seed: departments, people, balances, payslips, tickets, holidays.
-- Credentials are seeded separately by `npm run seed` because password hashes are
-- produced by the application's own hasher, not by SQL.
-- ---------------------------------------------------------------------------
INSERT INTO helpdesk.department (id, name) VALUES
  ('ENG', 'Engineering'), ('FIN', 'Finance'), ('PEO', 'People'), ('ITS', 'IT Services'),
  ('SAL', 'Sales'), ('LEG', 'Legal')
ON CONFLICT (id) DO NOTHING;

INSERT INTO helpdesk.employee (employee_id, username, work_email, full_name, job_title, department_id, role, manager_id, joined_on, status) VALUES
  ('E101', 'amara.rao',      'amara.rao@northwind.example',      'Amara Rao',      'Engineering Manager',      'ENG', 'employee', NULL,  '2021-04-12', 'active'),
  ('E102', 'rohan.mehta',    'rohan.mehta@northwind.example',    'Rohan Mehta',    'Backend Engineer',         'ENG', 'employee', 'E101', '2023-02-06', 'active'),
  ('E103', 'sneha.iyer',     'sneha.iyer@northwind.example',     'Sneha Iyer',     'Financial Analyst',        'FIN', 'employee', 'E105', '2022-11-21', 'active'),
  ('E104', 'vikram.nair',    'vikram.nair@northwind.example',    'Vikram Nair',    'IT Support Administrator', 'ITS', 'it_admin', NULL,  '2020-08-03', 'active'),
  ('E105', 'ananya.gupta',   'ananya.gupta@northwind.example',   'Ananya Gupta',   'HR Administrator',         'PEO', 'hr_admin', NULL,  '2019-06-17', 'active'),
  ('E106', 'karthik.reddy',  'karthik.reddy@northwind.example',  'Karthik Reddy',  'Account Executive',        'SAL', 'employee', 'E105', '2024-01-15', 'active'),
  ('E107', 'meera.joshi',    'meera.joshi@northwind.example',    'Meera Joshi',    'Compliance Auditor',       'LEG', 'auditor',  NULL,  '2021-09-01', 'active'),
  ('E108', 'arjun.desai',    'arjun.desai@northwind.example',    'Arjun Desai',    'Data Engineer',            'ENG', 'employee', 'E101', '2023-07-10', 'active'),
  ('E109', 'divya.menon',    'divya.menon@northwind.example',    'Divya Menon',    'Systems Analyst',          'ITS', 'employee', 'E104', '2022-03-28', 'active'),
  ('E110', 'farhan.qureshi', 'farhan.qureshi@northwind.example', 'Farhan Qureshi', 'Payroll Specialist',       'FIN', 'employee', 'E105', '2020-12-07', 'active')
ON CONFLICT (employee_id) DO NOTHING;

INSERT INTO helpdesk.leave_balance (employee_id, annual_entitlement, annual_used, as_of) VALUES
  ('E101', 18, 6,  '2026-12-15'), ('E102', 18, 11, '2026-12-15'), ('E103', 18, 4,  '2026-12-15'),
  ('E104', 18, 9,  '2026-12-15'), ('E105', 18, 3,  '2026-12-15'), ('E106', 18, 12, '2026-12-15'),
  ('E107', 18, 7,  '2026-12-15'), ('E108', 18, 2,  '2026-12-15'), ('E109', 18, 10, '2026-12-15'),
  ('E110', 18, 5,  '2026-12-15')
ON CONFLICT (employee_id) DO NOTHING;

INSERT INTO helpdesk.payslip (employee_id, period, gross_inr, deductions_inr, issued_on) VALUES
  ('E102', '2026-11', 145000, 21500, '2026-11-30'),
  ('E102', '2026-10', 145000, 21000, '2026-10-31'),
  ('E103', '2026-11', 98000,  14200, '2026-11-30'),
  ('E106', '2026-11', 88000,  12800, '2026-11-30')
ON CONFLICT (employee_id, period) DO NOTHING;

INSERT INTO helpdesk.leave_request (employee_id, leave_type, start_date, end_date, days, status) VALUES
  ('E102', 'annual', '2026-09-14', '2026-09-18', 5, 'approved'),
  ('E102', 'sick',   '2026-10-06', '2026-10-06', 1, 'approved'),
  ('E103', 'annual', '2026-12-24', '2026-12-31', 5, 'pending')
ON CONFLICT DO NOTHING;

INSERT INTO helpdesk.it_ticket (employee_id, subject, body, category, status) VALUES
  ('E102', 'VPN drops every 20 minutes', 'The approved VPN client disconnects roughly every twenty minutes on home broadband.', 'access', 'open'),
  ('E109', 'Laptop fan noise', 'The laptop fan runs continuously after the latest update.', 'hardware', 'in_progress')
ON CONFLICT DO NOTHING;

INSERT INTO helpdesk.company_holiday (holiday_date, name, region) VALUES
  ('2027-01-01', 'New Year''s Day', 'IN'),
  ('2027-01-26', 'Republic Day', 'IN'),
  ('2027-08-15', 'Independence Day', 'IN'),
  ('2027-10-02', 'Gandhi Jayanti', 'IN')
ON CONFLICT DO NOTHING;
