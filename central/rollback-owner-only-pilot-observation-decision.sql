-- rollback for observation-decision ledger (SWARM-1415 item 2) — review only
BEGIN;
SET LOCAL search_path = public, pg_temp;
DROP TRIGGER IF EXISTS owner_only_pilot_observation_decision_immutable_trg
  ON owner_only_pilot_observation_decision;
DROP FUNCTION IF EXISTS owner_only_pilot_observation_decision_immutable();
DROP TABLE IF EXISTS owner_only_pilot_observation_decision;
COMMIT;