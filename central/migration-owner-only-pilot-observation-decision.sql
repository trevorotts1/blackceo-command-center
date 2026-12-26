-- SWARM-1415 item 2 — observation-decision consumption ledger (append-only).
-- Review-only delta: apply AFTER migration-owner-only-pilot-store.sql (f040393d base
-- already creates owner_only_pilot_state, owner_only_pilot_observation and
-- ats_owner_only_operator / _login). This table makes an authoritative observation
-- decision single-use so a refresh can never be a self-restamp or a replay.
BEGIN;
SET LOCAL search_path = public, pg_temp;

CREATE TABLE owner_only_pilot_observation_decision (
  decision_sha256 text PRIMARY KEY CHECK (decision_sha256 ~ '^[0-9a-f]{64}$'),
  installation_id text NOT NULL REFERENCES installations(id) ON DELETE RESTRICT,
  installation_epoch bigint NOT NULL CHECK (installation_epoch > 0),
  active_release_digest text NOT NULL CHECK (active_release_digest ~ '^[0-9a-f]{64}$'),
  state_sha256 text NOT NULL CHECK (state_sha256 ~ '^[0-9a-f]{64}$'),
  revoked boolean NOT NULL CHECK (revoked = false),
  checked_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  authority_key_id text NOT NULL CHECK (authority_key_id ~ '^[0-9a-f]{64}$'),
  consumed_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT owner_only_pilot_observation_decision_window_chk
    CHECK (expires_at > checked_at AND expires_at <= checked_at + interval '300 seconds'),
  CONSTRAINT owner_only_pilot_observation_decision_state_fk
    FOREIGN KEY (installation_id, installation_epoch, active_release_digest, state_sha256)
    REFERENCES owner_only_pilot_state
      (installation_id, installation_epoch, active_release_digest, state_sha256)
    ON DELETE RESTRICT
);
CREATE INDEX owner_only_pilot_observation_decision_installation
  ON owner_only_pilot_observation_decision (installation_id, consumed_at);

CREATE OR REPLACE FUNCTION owner_only_pilot_observation_decision_immutable()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'owner_only_pilot_observation_decision is append-only';
END
$$;
CREATE TRIGGER owner_only_pilot_observation_decision_immutable_trg
  BEFORE UPDATE OR DELETE ON owner_only_pilot_observation_decision
  FOR EACH ROW EXECUTE FUNCTION owner_only_pilot_observation_decision_immutable();

REVOKE ALL ON owner_only_pilot_observation_decision FROM PUBLIC;
-- Operator role (from migration-owner-only-pilot-store.sql): consume-once ledger
-- needs SELECT + INSERT only; no UPDATE/DELETE. Runtime reader gets nothing.
GRANT SELECT, INSERT ON owner_only_pilot_observation_decision TO ats_owner_only_operator;
COMMIT;