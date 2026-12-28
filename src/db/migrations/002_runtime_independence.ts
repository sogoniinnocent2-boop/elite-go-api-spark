export const version = '002_runtime_independence';

export const up = `
ALTER TABLE users ADD COLUMN IF NOT EXISTS uid text;
UPDATE users SET uid = COALESCE(firebase_uid, id::text) WHERE uid IS NULL;
ALTER TABLE users ALTER COLUMN uid SET NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS users_uid_unique ON users(uid);
ALTER TABLE users ADD COLUMN IF NOT EXISTS custom_claims jsonb NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE users ADD COLUMN IF NOT EXISTS staging_test_account boolean NOT NULL DEFAULT false;
ALTER TABLE users ADD COLUMN IF NOT EXISTS deleted_at timestamptz;
ALTER TABLE users ADD COLUMN IF NOT EXISTS last_login_at timestamptz;
ALTER TABLE users ADD CONSTRAINT users_account_status_check
  CHECK (account_status IN ('ACTIVE', 'SUSPENDED', 'DISABLED', 'DELETED'));
ALTER TABLE users ADD CONSTRAINT users_email_normalized CHECK (email = lower(btrim(email)));

ALTER TABLE refresh_sessions ADD COLUMN IF NOT EXISTS family_id uuid NOT NULL DEFAULT gen_random_uuid();
ALTER TABLE refresh_sessions ADD COLUMN IF NOT EXISTS auth_time timestamptz NOT NULL DEFAULT now();
ALTER TABLE refresh_sessions ADD COLUMN IF NOT EXISTS revoked_reason text;
CREATE INDEX IF NOT EXISTS idx_refresh_sessions_family ON refresh_sessions(family_id);
CREATE INDEX IF NOT EXISTS idx_refresh_sessions_active ON refresh_sessions(user_id) WHERE revoked_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_login_attempts_ip_time ON login_attempts(ip_hash, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_password_reset_user ON password_reset_tokens(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_security_events_time ON security_events(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_account_audit_user ON account_audit_logs(user_id, created_at DESC);

CREATE TABLE email_verification_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

-- Authoritative application records. Existing business services address records by
-- collection path and id; PostgreSQL stores, indexes and serialises every write.
CREATE TABLE app_documents (
  path text PRIMARY KEY,
  collection_path text NOT NULL,
  doc_id text NOT NULL,
  data jsonb NOT NULL,
  version bigint NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (collection_path, doc_id)
);
CREATE INDEX idx_app_documents_collection ON app_documents(collection_path, doc_id);
CREATE INDEX idx_app_documents_data ON app_documents USING gin (data jsonb_path_ops);
CREATE INDEX idx_app_documents_updated ON app_documents(updated_at DESC);

-- Private binary objects (documents, selfies, attachments), encrypted by the API.
CREATE TABLE private_files (
  storage_key text PRIMARY KEY,
  owner_uid text NOT NULL,
  mime_type text NOT NULL,
  byte_size bigint NOT NULL CHECK (byte_size > 0),
  sha256 text NOT NULL,
  cipher bytea NOT NULL,
  iv bytea NOT NULL,
  auth_tag bytea NOT NULL,
  scan_status text NOT NULL DEFAULT 'SIGNATURE_CHECKED',
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_private_files_owner ON private_files(owner_uid);

CREATE TABLE file_access_tokens (
  token_hash text PRIMARY KEY,
  storage_key text NOT NULL REFERENCES private_files(storage_key) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE firebase_migration_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  started_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  status text NOT NULL,
  report jsonb NOT NULL DEFAULT '{}'::jsonb
);

CREATE TABLE operational_events (
  id bigserial PRIMARY KEY,
  category text NOT NULL,
  code text NOT NULL,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX idx_operational_events_time ON operational_events(created_at DESC);

ALTER TABLE staging_test_fixtures ADD COLUMN IF NOT EXISTS persona text;
ALTER TABLE staging_test_fixtures ADD COLUMN IF NOT EXISTS reset_at timestamptz;
ALTER TABLE staging_test_fixtures ADD COLUMN IF NOT EXISTS created_by uuid REFERENCES users(id);

INSERT INTO roles(code, description) VALUES
  ('PASSENGER', 'Passenger'),
  ('DRIVER', 'Elite Driver'),
  ('TAXI_DRIVER', 'Taxi Driver'),
  ('FLEET_OWNER', 'Fleet Owner'),
  ('FLEET_DRIVER', 'Fleet Driver'),
  ('SUPER_ADMIN', 'Super administrator'),
  ('FOUNDER', 'Founder'),
  ('FOUNDER_DELEGATE', 'Founder delegate'),
  ('OPERATIONS_ADMIN', 'Operations administrator'),
  ('SAFETY_OFFICER', 'Safety officer'),
  ('SUPPORT_AGENT', 'Support agent'),
  ('FINANCE_ADMIN', 'Finance administrator'),
  ('MARKETING_ADMIN', 'Marketing administrator')
ON CONFLICT (code) DO NOTHING;

INSERT INTO permissions(code, description) VALUES
  ('trips.request', 'Request trips'),
  ('trips.drive', 'Accept and drive trips'),
  ('taxi.operate', 'Operate taxi services'),
  ('fleet.manage', 'Manage own fleet'),
  ('admin.access', 'Access the Admin Command Centre'),
  ('admin.users', 'Manage users'),
  ('admin.drivers', 'Review drivers'),
  ('admin.operations', 'Manage operations'),
  ('admin.safety', 'Manage safety'),
  ('admin.support', 'Manage support'),
  ('admin.finance', 'View finance'),
  ('admin.marketing', 'Manage marketing'),
  ('admin.platform', 'Manage platform settings')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions(role_id, permission_id)
SELECT r.id, p.id FROM (VALUES
  ('PASSENGER','trips.request'),
  ('DRIVER','trips.drive'),
  ('TAXI_DRIVER','taxi.operate'),
  ('FLEET_DRIVER','taxi.operate'),
  ('FLEET_OWNER','fleet.manage'),
  ('SUPER_ADMIN','admin.access'),('SUPER_ADMIN','admin.users'),('SUPER_ADMIN','admin.drivers'),
  ('SUPER_ADMIN','admin.operations'),('SUPER_ADMIN','admin.safety'),('SUPER_ADMIN','admin.support'),
  ('SUPER_ADMIN','admin.finance'),('SUPER_ADMIN','admin.marketing'),('SUPER_ADMIN','admin.platform'),
  ('FOUNDER','admin.access'),('FOUNDER','admin.users'),('FOUNDER','admin.drivers'),
  ('FOUNDER','admin.operations'),('FOUNDER','admin.safety'),('FOUNDER','admin.support'),
  ('FOUNDER','admin.finance'),('FOUNDER','admin.marketing'),('FOUNDER','admin.platform'),
  ('FOUNDER_DELEGATE','admin.access'),
  ('OPERATIONS_ADMIN','admin.access'),('OPERATIONS_ADMIN','admin.users'),('OPERATIONS_ADMIN','admin.drivers'),
  ('OPERATIONS_ADMIN','admin.operations'),
  ('SAFETY_OFFICER','admin.access'),('SAFETY_OFFICER','admin.safety'),
  ('SUPPORT_AGENT','admin.access'),('SUPPORT_AGENT','admin.support'),
  ('FINANCE_ADMIN','admin.access'),('FINANCE_ADMIN','admin.finance'),
  ('MARKETING_ADMIN','admin.access'),('MARKETING_ADMIN','admin.marketing')
) AS m(role_code, perm_code)
JOIN roles r ON r.code = m.role_code
JOIN permissions p ON p.code = m.perm_code
ON CONFLICT DO NOTHING;

INSERT INTO vehicle_categories(code, min_year_elite_driver, min_year_taxi, seats, quantum_allowed_taxi, quantum_allowed_elite_driver) VALUES
  ('STANDARD', 2006, 2010, 4, true, false),
  ('XL', 2006, 2010, 7, true, false),
  ('MINIBUS', NULL, 2010, 15, true, false)
ON CONFLICT (code) DO NOTHING;
`;
