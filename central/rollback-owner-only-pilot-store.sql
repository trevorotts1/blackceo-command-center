-- rollback for owner-only pilot runtime store (FOR REVIEW ONLY; one transaction)
-- Reverses migration-owner-only-pilot-store.sql. Does not delete installations/sessions.
BEGIN;
SET LOCAL search_path = public, pg_temp;

REVOKE EXECUTE ON FUNCTION owner_only_pilot_runtime_read(text,bigint,text)
  FROM ats_owner_only_reader;
REVOKE ALL ON FUNCTION owner_only_pilot_runtime_read(text,bigint,text) FROM PUBLIC;
REVOKE ALL ON owner_only_pilot_runtime_v1 FROM ats_owner_only_reader;
REVOKE ats_owner_only_reader FROM ats_owner_only_login;
REVOKE USAGE ON SCHEMA public FROM ats_owner_only_reader;
DO $$
BEGIN
  EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM ats_owner_only_login', current_database());
END
$$;
REVOKE EXECUTE ON FUNCTION owner_only_pilot_lock_installation(text) FROM ats_owner_only_operator;
REVOKE ALL ON FUNCTION owner_only_pilot_lock_installation(text) FROM PUBLIC;
REVOKE SELECT, INSERT ON owner_only_pilot_state FROM ats_owner_only_operator;
REVOKE SELECT, INSERT, UPDATE ON owner_only_pilot_observation FROM ats_owner_only_operator;
REVOKE USAGE ON SCHEMA public FROM ats_owner_only_operator;
REVOKE ats_owner_only_operator FROM ats_owner_only_operator_login;
DO $$
BEGIN
  EXECUTE format('REVOKE CONNECT ON DATABASE %I FROM ats_owner_only_operator_login', current_database());
END
$$;

DROP FUNCTION IF EXISTS owner_only_pilot_runtime_read(text,bigint,text);
DROP FUNCTION IF EXISTS owner_only_pilot_lock_installation(text);
DROP VIEW IF EXISTS owner_only_pilot_runtime_v1;
DROP TRIGGER IF EXISTS owner_only_pilot_state_no_truncate_trg ON owner_only_pilot_state;
DROP FUNCTION IF EXISTS owner_only_pilot_state_no_truncate();
DROP TRIGGER IF EXISTS owner_only_pilot_state_no_mutate ON owner_only_pilot_state;
DROP FUNCTION IF EXISTS owner_only_pilot_state_immutable();
DROP TABLE IF EXISTS owner_only_pilot_observation;
DROP TABLE IF EXISTS owner_only_pilot_state;

-- Optional after confirming no dependencies:
-- DROP ROLE IF EXISTS ats_owner_only_login;
-- DROP ROLE IF EXISTS ats_owner_only_reader;
-- DROP ROLE IF EXISTS ats_owner_only_operator_login;
-- DROP ROLE IF EXISTS ats_owner_only_operator;
COMMIT;
