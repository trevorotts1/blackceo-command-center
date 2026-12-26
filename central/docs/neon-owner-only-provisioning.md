# Owner-only pilot store: existing-database provisioning

Status: engineering delta for SWARM-1415 item 4 plus the ledger-1441 correction against
integration 88e0a6d. New-ish file; no live run. It is separate from
central/tools/bootstrap-neon.mjs, which remains the bootstrap for a brand-new empty Neon
database (schema, ats_runtime, ats_runtime_login, runtime URL file).

**What was missing on main at dispatch:** the empty-database bootstrap existed, but there
was no command to (a) apply the canonical owner-only migrations to an existing Skill 87
database, (b) give the two #1122 least-privilege login roles distinct credentials,
(c) check their role attributes/grants, or (d) revoke and reversibly disable them. #1122's
migration creates ats_owner_only_reader, ats_owner_only_login, ats_owner_only_operator and
ats_owner_only_operator_login but explicitly leaves their passwords unset ("set login
passwords out of band"). This command is that out-of-band operator step.

## Preconditions

- Apply only after #1122's migration-owner-only-pilot-store.sql is on main (integration
  base f040393d copy SHA-256 2c0a78742657b3b6dada3650a9ac76a8a05ea5a41c10f842ebeebaaadfc1377f).
- The integration also carries item 2's approved observation-decision ledger migration:
  migration-owner-only-pilot-observation-decision.sql, SHA-256
  f06428fd6b88f24b9d2b69dc8e1e4bbd78fad4caa36947d4d11e8b48293fea3a.
  It is ordered AFTER the base store migration and its rollback runs BEFORE the base
  rollback (it has an FK to owner_only_pilot_state).
- The database already has the canonical main schema.sql (the base installations table
  must exist). For an empty dedicated DB, run bootstrap-neon.mjs first.
- Use a direct owner/admin URL in an owner-only file (mode 0600) - never a command
  argument, shell history, or a build log. The admin role needs role-creation and
  schema-creation privileges (the normal main bootstrap provisioning owner has them).
- The database-level PUBLIC hardening from bootstrap-neon.mjs must still be intact:
  PUBLIC has no CONNECT/TEMPORARY on this database, and no CREATE on schema public.
- Choose two new, not-yet-existing credential file paths in an owner-only directory.
  They map to OWNER_ONLY_PILOT_DATABASE_URL (reader, use the pooled host) and
  OWNER_ONLY_PILOT_OPERATOR_DATABASE_URL (operator, direct host).
- Operator TLS: pass --operator-ca-file (absolute PEM CA path; optional
  --operator-ca-sha256 to pin it) and --operator-expected-target host:5432/database.
  The operator URL file is written with ?sslmode=verify-full&sslrootcert=<encoded path>;
  the reader URL file stays a bare pooled DSN (core.ts adds TLS and rejects query options).

## Commands

All commands read the admin URL from a file and pin the expected host/database. Nothing
is printed except JSON facts; URLs and passwords never appear in stdout or evidence.
check is read-only. apply/disable/enable/rollback without --apply only print the plan and
exit 0. check exit 2 means not complete (e.g. absent); it is not an authorization.

```sh
# Read-only inspection (exit 0 only when the migration + role contract are canonical).
node central/tools/provision-owner-only-store.mjs check \
  --admin-url-file "$PRIVATE_ADMIN_URL_FILE" \
  --expect-host "$EXPECTED_DIRECT_HOST" --expect-database "$EXPECTED_DATABASE"

# Preview (no writes) then apply in one transaction. The ordered transaction applies the
# base migration THEN the observation-decision ledger migration. Use the exact approved
# SQL checksums rather than these example values.
node central/tools/provision-owner-only-store.mjs apply \
  --admin-url-file "$PRIVATE_ADMIN_URL_FILE" \
  --expect-host "$EXPECTED_DIRECT_HOST" --expect-database "$EXPECTED_DATABASE" \
  --pooled-host "$EXPECTED_POOLED_HOST" \
  --reader-url-file "$OWNER_ONLY_PILOT_DATABASE_URL_FILE" \
  --operator-url-file "$OWNER_ONLY_PILOT_OPERATOR_DATABASE_URL_FILE" \
  --expect-migration-sha256 "$APPROVED_MIGRATION_SHA256" \
  --expect-decision-migration-sha256 "$APPROVED_DECISION_MIGRATION_SHA256" \
  --operator-ca-file "$APPROVED_NEON_CA_FILE" \
  --operator-ca-sha256 "$APPROVED_NEON_CA_SHA256" \
  --operator-expected-target "$EXPECTED_DIRECT_HOST:5432/$EXPECTED_DATABASE"
# Same command plus --apply performs it. On success it writes both owner-only
# credential files atomically via .pending files; it never prints the URLs.
# Export OWNER_ONLY_PILOT_OPERATOR_EXPECTED_TARGET to the derived operatorExpectedTarget.

# Revoke logins and database CONNECT, reversibly (no state/schema/evidence is dropped):
node central/tools/provision-owner-only-store.mjs disable --apply --reason "..." \
  --admin-url-file ... --expect-host ... --expect-database ...
node central/tools/provision-owner-only-store.mjs enable --apply \
  --admin-url-file ... --expect-host ... --expect-database ...

# Authorized destructive rollback: safe-disable first, ledger rollback, then base rollback.
node central/tools/provision-owner-only-store.mjs rollback --apply \
  --admin-url-file ... --expect-host ... --expect-database ... \
  --expect-rollback-sha256 bb268d138b470166151cf6fbe2e955687720abfcf12110027c249378cbbfa994 \
  --expect-decision-rollback-sha256 1f9ff01fe42b0ee3823a5252314f7ed5b258b1e04feba048de30de3206388088
```

## What apply does (single transaction)

1. Takes the pg_try_advisory_xact_lock(87, 88) target lock and requires current_database()
   == --expect-database, the canonical base schema present, and ZERO owner-only store and
   ledger objects (partial state is refused, not guessed).
2. Refuses any pre-existing owner-only role that has SUPERUSER/CREATEDB/CREATEROLE/
   REPLICATION/BYPASSRLS.
3. Applies migration-owner-only-pilot-store.sql, then the approved
   migration-owner-only-pilot-observation-decision.sql (ordered installation). Both are
   checked against supplied SHA-256 flags when present.
4. Generates two independent 36-byte random base64url passwords, sets them with
   transaction-local set_config parameters (never inline SQL), and never prints them.
5. Verifies the contract before COMMIT and only then links both private credential files:
   - all four roles exist; group roles are NOLOGIN; both logins are LOGIN + INHERIT;
     no elevated attributes; no expiry; no role memberships beyond the exact pairs
     ats_owner_only_login -> ats_owner_only_reader and
     ats_owner_only_operator_login -> ats_owner_only_operator;
   - reader login: CONNECT + public USAGE + EXECUTE on owner_only_pilot_runtime_read
     only; zero table/view privileges; no TEMPORARY/CREATE; NO ledger privileges;
   - operator login: CONNECT + public USAGE + EXECUTE on
     owner_only_pilot_lock_installation only; exactly SELECT+INSERT on
     owner_only_pilot_state and SELECT+INSERT+UPDATE on owner_only_pilot_observation;
     no other table grants; no read-function EXECUTE; no TEMPORARY/CREATE;
   - AFTER the ledger migration is present, and only then, exactly the two additional
     operator ledger grants are accepted: SELECT + INSERT on
     owner_only_pilot_observation_decision. Ledger UPDATE/DELETE/TRUNCATE/REFERENCES/
     TRIGGER, any extra table grant, and any ledger privilege without the complete
     ledger migration (table + immutable function + trigger) fail closed as unexpected.
   - every table-privilege kind checked: SELECT, INSERT, UPDATE, DELETE, TRUNCATE,
     REFERENCES, TRIGGER.
6. Any failure -> ROLLBACK and the pending credential files are removed. A committed
   database is not retried: apply refuses when the migrations are already applied, so a
   lost response must be reconciled with check (never blindly re-run).

## Reversible disable

disable --apply sets both login roles NOLOGIN and revokes CONNECT on the database from
them. It does not drop roles, tables, states, observations, decisions or grants. It
returns evidenceBefore/evidenceAfter row-count objects and refuses the change if any
evidence count changed; evidencePreserved: true is asserted. enable --apply restores
CONNECT and LOGIN and re-verifies the full contract, including the two ledger grants when
the ledger is present. check reports loginState: "disabled" (still ok when the rest of
the contract matches), so a valid disabled state is not drift.

## Rollback evidence and re-apply

rollback --apply runs in this order within ONE transaction:
  1. evaluates the pre-rollback contract, records evidenceBefore counts (installations,
     owner_only_pilot_state, owner_only_pilot_observation, owner_only_pilot_observation_decision);
  2. SAFE DISABLE FIRST: sets both login roles NOLOGIN and revokes CONNECT; verifies a
     valid disabled contract and that evidence counts are unchanged;
  3. if the ledger migration is present, runs its approved rollback FIRST (drops its
     trigger/function/table); then runs the base rollback;
  4. verifies migrationState and ledgerState are absent and installations count is
     unchanged; returns evidenceBefore, rollbackOrder: ["observation_decision",
     "owner_only_store"], safeDisable: true and evidencePreservedBeforeRollback: true.
It does not DROP login roles (the reviewed rollback leaves that as an optional manual
step). apply after a rollback re-enables the retained login roles (ALTER ROLE ... LOGIN)
and re-applies both migrations in order.

Synthetic PGlite evidence for the correction: see the correction lane evidence JSON/logs
(fixture-only; no Neon, no live claims).


## FLEET6 follow-up: existing disabled-by-default installation + PostgreSQL 18 creator ADMIN-only edges

### PostgreSQL 16+/18 creator ADMIN-only membership (inspect only; no privilege granted)

When a role with CREATEROLE (or a superuser) creates a role, PostgreSQL 16+ automatically
records an ADMIN-only membership from the creator to the new role:
`admin_option=true, inherit_option=false, set_option=false`. On the pilot server this
produced four such edges (one per migration-created role). `readProvisioningSnapshot`
now reads `admin_option`, `member_createrole` and `member_superuser`, and
`evaluateProvisioningContract` accepts ONLY that exact shape for the four owner-only role
names when the member is a CREATEROLE role or superuser. It records
`creatorAdminOnlyEdges: N` in the contract/inspection result.

This is not a privilege: ADMIN does not imply INHERIT or SET, and cannot be SET ROLE'd.
The contract still fails closed on any ADMIN option on the two effective login→group
memberships, any admin-only edge granted to a non-CREATEROLE/non-superuser role, any
admin edge with inherit/set true, and every unexpected membership edge. No grant is
created or changed by this inspection.

### Existing preflight for a disabled-by-default installation

After base-only provisioning (base migration applied, ledger absent, logins enabled, zero
`owner_only_pilot_state`/`owner_only_pilot_observation` rows) the store is disabled by
default; a full `apply` must not be re-run. There is a read-only preflight and an ordered
ledger-only upgrade:

```sh
# Read-only preflight; exit 0 = ready (existing base-only, disabled state).
node central/tools/provision-owner-only-store.mjs apply-ledger \
  --admin-url-file "$PRIVATE_ADMIN_URL_FILE" \
  --expect-host "$EXPECTED_DIRECT_HOST" --expect-database "$EXPECTED_DATABASE" \
  --decision-migration-file "$APPROVED_DECISION_MIGRATION_FILE" \
  --expect-decision-migration-sha256 "$APPROVED_DECISION_MIGRATION_SHA256"

# Same command plus --apply performs only the ledger migration, after preflight.
```

`preflightLedgerUpgrade(client)` (read-only) requires: base migration applied,
ledgerState absent (not partial/already applied), contract ok, loginState enabled, and
exactly zero state/observation rows. It returns `ready`, counts, `creatorAdminOnlyEdges`
and `nextAction: "apply-ledger"`; it blocks a fresh/absent installation or an active
installation. `applyLedgerUpgrade(client, ...)` re-runs that preflight in the transaction,
applies ONLY `migration-owner-only-pilot-observation-decision.sql`, then verifies
ledgerState applied, the full ledger-aware grant contract (7 operator grants), loginState
enabled, and unchanged evidence counts. It writes no passwords/URLs, does not touch
reader or operator credentials, and changes no grant or PUBLIC privilege beyond what the
approved ledger migration itself defines (REVOKE ALL from PUBLIC on the new table;
GRANT SELECT,INSERT to ats_owner_only_operator only).

Existing changed files in the normal apply path are unchanged in behavior; FLEET6 adds
`apply-ledger` and the PG18 creator-admin inspection to the same module. Operator-side
preflight must also exclude template/maintenance databases from unrelated workspace
comparison (datistemplate / postgres); that check lives in the operator handoff rather
than this generic tool.
