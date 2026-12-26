-- owner-only pilot runtime store — PostgreSQL migration (FOR REVIEW ONLY; DO NOT APPLY TO PRODUCTION)
-- Companion module: owner-only-pilot-store.ts. Rollback: rollback-owner-only-pilot-store.sql.
-- One transaction: evidence + observation + immutable trigger + security-definer reader
-- function + dedicated roles/grants all commit together (fail-closed).
BEGIN;
SET LOCAL search_path = public, pg_temp;

-- Fail closed instead of masking an incompatible pre-existing object.
DO $$
BEGIN
  IF to_regclass('public.owner_only_pilot_state') IS NOT NULL
     OR to_regclass('public.owner_only_pilot_observation') IS NOT NULL
     OR to_regclass('public.owner_only_pilot_runtime_v1') IS NOT NULL
     OR to_regprocedure('public.owner_only_pilot_runtime_read(text,bigint,text)') IS NOT NULL
     OR to_regprocedure('public.owner_only_pilot_lock_installation(text)') IS NOT NULL THEN
    RAISE EXCEPTION 'owner-only pilot store objects already exist; inspect before re-running migration';
  END IF;
END
$$;

CREATE TABLE owner_only_pilot_state (
  installation_id text NOT NULL REFERENCES installations(id) ON DELETE RESTRICT,
  installation_epoch bigint NOT NULL CHECK (installation_epoch > 0),
  active_release_digest text NOT NULL CHECK (active_release_digest ~ '^[0-9a-f]{64}$'),
  state_sha256 text NOT NULL CHECK (state_sha256 ~ '^[0-9a-f]{64}$'),
  state_file_sha256 text NOT NULL CHECK (state_file_sha256 ~ '^[0-9a-f]{64}$'),
  state_bytes bytea NOT NULL CHECK (octet_length(state_bytes) BETWEEN 2 AND 131072),
  authorization_expires_at timestamptz NOT NULL,
  issued_at timestamptz NOT NULL,
  operator_key_id text NOT NULL CHECK (operator_key_id ~ '^[0-9a-f]{64}$'),
  received_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT owner_only_pilot_state_pk PRIMARY KEY (installation_id, state_sha256),
  CONSTRAINT owner_only_pilot_state_identity_uniq UNIQUE
    (installation_id, installation_epoch, active_release_digest, state_sha256),
  CONSTRAINT owner_only_pilot_state_window_chk CHECK (authorization_expires_at > issued_at)
);

CREATE INDEX owner_only_pilot_state_identity
  ON owner_only_pilot_state (installation_id, installation_epoch, active_release_digest);

-- Short-lived revocation observability is a separate, mutable row. It is not
-- part of the operator-signed evidence and is never a signature claim.
CREATE TABLE owner_only_pilot_observation (
  installation_id text PRIMARY KEY REFERENCES installations(id) ON DELETE RESTRICT,
  installation_epoch bigint NOT NULL CHECK (installation_epoch > 0),
  active_release_digest text NOT NULL CHECK (active_release_digest ~ '^[0-9a-f]{64}$'),
  state_sha256 text NOT NULL CHECK (state_sha256 ~ '^[0-9a-f]{64}$'),
  revoked boolean NOT NULL DEFAULT false,
  observed_at timestamptz NOT NULL,
  fresh_until timestamptz NOT NULL,
  revoked_at timestamptz,
  reason text,
  CONSTRAINT owner_only_pilot_observation_state_fk FOREIGN KEY
    (installation_id, installation_epoch, active_release_digest, state_sha256)
    REFERENCES owner_only_pilot_state
    (installation_id, installation_epoch, active_release_digest, state_sha256),
  CONSTRAINT owner_only_pilot_observation_fresh_chk CHECK
    (fresh_until > observed_at AND fresh_until <= observed_at + interval '300 seconds'),
  CONSTRAINT owner_only_pilot_observation_revoked_chk CHECK
    (revoked = false OR (revoked_at IS NOT NULL AND revoked_at >= observed_at))
);

CREATE INDEX owner_only_pilot_observation_state
  ON owner_only_pilot_observation (installation_id, state_sha256);

-- Evidence rows are append-only. Operator rotation inserts a new state and
-- moves the observation pointer; it never rewrites signed evidence.
CREATE OR REPLACE FUNCTION owner_only_pilot_state_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'owner_only_pilot_state is immutable; rotate by inserting a new state';
END
$$;
CREATE TRIGGER owner_only_pilot_state_no_mutate
  BEFORE UPDATE OR DELETE ON owner_only_pilot_state
  FOR EACH ROW EXECUTE FUNCTION owner_only_pilot_state_immutable();
CREATE OR REPLACE FUNCTION owner_only_pilot_state_no_truncate() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'owner_only_pilot_state is immutable; TRUNCATE is forbidden';
END
$$;
CREATE TRIGGER owner_only_pilot_state_no_truncate_trg
  BEFORE TRUNCATE ON owner_only_pilot_state
  FOR EACH STATEMENT EXECUTE FUNCTION owner_only_pilot_state_no_truncate();

-- Read view: active/current-epoch/release/nonrevoked invariants are IN the view.
-- Only the security-definer reader function below is granted to the runtime role.
CREATE VIEW owner_only_pilot_runtime_v1 AS
SELECT s.installation_id,
       s.installation_epoch,
       s.active_release_digest,
       s.state_sha256,
       s.state_file_sha256,
       s.state_bytes,
       s.authorization_expires_at,
       s.issued_at,
       s.operator_key_id,
       o.observed_at,
       o.fresh_until,
       o.revoked,
       o.revoked_at,
       i.active AS installation_active,
       i.epoch AS installation_current_epoch,
       i.release_hash AS installation_current_release
FROM owner_only_pilot_state s
JOIN owner_only_pilot_observation o
  ON o.installation_id = s.installation_id
 AND o.installation_epoch = s.installation_epoch
 AND o.active_release_digest = s.active_release_digest
 AND o.state_sha256 = s.state_sha256
JOIN installations i ON i.id = s.installation_id
WHERE i.active IS TRUE
  AND i.epoch = s.installation_epoch
  AND i.release_hash = s.active_release_digest
  AND o.revoked IS FALSE;

-- Parameterised, fixed search_path, no dynamic SQL: the ONLY reader entry point.
-- All installation/epoch/release/time invariants are evaluated inside the DB.
CREATE OR REPLACE FUNCTION owner_only_pilot_runtime_read(
  p_installation_id text,
  p_installation_epoch bigint,
  p_active_release_digest text
) RETURNS SETOF owner_only_pilot_runtime_v1
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT v.*
  FROM owner_only_pilot_runtime_v1 v
  WHERE v.installation_id = p_installation_id
    AND v.installation_epoch = p_installation_epoch
    AND v.active_release_digest = p_active_release_digest
    AND v.installation_active IS TRUE
    AND v.installation_current_epoch = p_installation_epoch
    AND v.installation_current_release = p_active_release_digest
    AND v.revoked IS FALSE
    AND v.observed_at <= now() + interval '300 seconds'
    AND v.fresh_until > now()
    AND v.authorization_expires_at > now()
  ORDER BY v.observed_at DESC
  LIMIT 1
$$;

-- Restricted operator row-lock entry point. Row-level locking requires UPDATE
-- privilege on at least one column, so the operator role is not granted direct
-- UPDATE on installations. The row lock is held for the caller transaction.
CREATE OR REPLACE FUNCTION owner_only_pilot_lock_installation(p_installation_id text)
RETURNS TABLE (id text, epoch bigint, release_hash text, active boolean)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT i.id, i.epoch, i.release_hash, i.active
  FROM installations i
  WHERE i.id = p_installation_id
  FOR UPDATE
$$;
REVOKE ALL ON FUNCTION owner_only_pilot_lock_installation(text) FROM PUBLIC;

REVOKE ALL ON owner_only_pilot_state, owner_only_pilot_observation, owner_only_pilot_runtime_v1 FROM PUBLIC;
REVOKE ALL ON FUNCTION owner_only_pilot_runtime_read(text,bigint,text) FROM PUBLIC;

-- Dedicated groups/login for the runtime reader (ats_* convention). No membership
-- in ats_runtime/neondb_owner. Set the login secret out of band after migration.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ats_owner_only_reader') THEN
    CREATE ROLE ats_owner_only_reader NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ats_owner_only_login') THEN
    CREATE ROLE ats_owner_only_login LOGIN;
  END IF;
END
$$;
GRANT USAGE ON SCHEMA public TO ats_owner_only_reader;
GRANT EXECUTE ON FUNCTION owner_only_pilot_runtime_read(text,bigint,text)
  TO ats_owner_only_reader;
GRANT ats_owner_only_reader TO ats_owner_only_login;
DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO ats_owner_only_login', current_database());
END
$$;

-- Restricted operator group/login: only state/observation privileges needed by
-- rotation/refresh/revoke; no admin membership and no direct UPDATE on installations.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ats_owner_only_operator') THEN
    CREATE ROLE ats_owner_only_operator NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ats_owner_only_operator_login') THEN
    CREATE ROLE ats_owner_only_operator_login LOGIN;
  END IF;
END
$$;
GRANT USAGE ON SCHEMA public TO ats_owner_only_operator;
GRANT SELECT, INSERT ON owner_only_pilot_state TO ats_owner_only_operator;
GRANT SELECT, INSERT, UPDATE ON owner_only_pilot_observation TO ats_owner_only_operator;
GRANT EXECUTE ON FUNCTION owner_only_pilot_lock_installation(text) TO ats_owner_only_operator;
GRANT ats_owner_only_operator TO ats_owner_only_operator_login;
DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO ats_owner_only_operator_login', current_database());
END
$$;

-- The runtime role gets EXECUTE on the function only — not SELECT on the view or
-- the base tables, and zero write privileges. Do not grant these to ats_runtime.
COMMIT;
