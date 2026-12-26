# Owner-only pilot store: existing-database provisioning

Status: engineering delta for SWARM-1415 item 4 (new file; no live run). It adds the
missing operator step for the #1122 owner-only pilot store migration. It is separate
from `central/tools/bootstrap-neon.mjs`, which remains the bootstrap for a brand-new
empty Neon database (schema, `ats_runtime`, `ats_runtime_login`, runtime URL file).

**What was missing on main at dispatch:** the empty-database bootstrap existed, but there
was no command to (a) apply a canonical migration to an existing Skill 87 database,
(b) give the two #1122 least-privilege login roles distinct credentials, (c) check their
role attributes/grants, or (d) revoke and reversibly disable them. #1122's migration
creates `ats_owner_only_reader`, `ats_owner_only_login`, `ats_owner_only_operator` and
`ats_owner_only_operator_login` but explicitly leaves their passwords unset ("set login
passwords out of band"). This command is that out-of-band operator step.

## Preconditions

- Apply only after #1122's `migration-owner-only-pilot-store.sql` is on main (integration
  base f040393d's copy SHA-256 `2c0a78742657b3b6dada3650a9ac76a8a05ea5a41c10f842ebeebaaadfc1377f`).
- The database already has the canonical main `schema.sql` (the base `installations`
  table must exist). For an empty dedicated DB, run `bootstrap-neon.mjs` first.
- Use a direct owner/admin URL in an owner-only file (mode 0600) - never a command
  argument, shell history, or a build log. The admin role needs role-creation and
  schema-creation privileges (the normal main bootstrap provisioning owner has them).
- The database-level PUBLIC hardening from `bootstrap-neon.mjs` must still be intact:
  PUBLIC has no CONNECT/TEMPORARY on this database, and no CREATE on schema public.
- Choose two new, not-yet-existing credential file paths in an owner-only directory.
  They map to `OWNER_ONLY_PILOT_DATABASE_URL` (reader, use the pooled host) and
  `OWNER_ONLY_PILOT_OPERATOR_DATABASE_URL` (operator, direct host).

## Commands

All commands read the admin URL from a file and pin the expected host/database. Nothing
is printed except JSON facts; URLs and passwords never appear in stdout or evidence.
`check` is read-only. `apply`/`disable`/`enable`/`rollback` without `--apply` only print
the plan and exit 0.

```sh
# Read-only inspection (exit 0 only when the migration + role contract are canonical).
node central/tools/provision-owner-only-store.mjs check \
  --admin-url-file "$PRIVATE_ADMIN_URL_FILE" \
  --expect-host "$EXPECTED_DIRECT_HOST" --expect-database "$EXPECTED_DATABASE"

# Preview (no writes) then apply in one transaction:
node central/tools/provision-owner-only-store.mjs apply \
  --admin-url-file "$PRIVATE_ADMIN_URL_FILE" \
  --expect-host "$EXPECTED_DIRECT_HOST" --expect-database "$EXPECTED_DATABASE" \
  --pooled-host "$EXPECTED_POOLED_HOST" \
  --reader-url-file "$OWNER_ONLY_PILOT_DATABASE_URL_FILE" \
  --operator-url-file "$OWNER_ONLY_PILOT_OPERATOR_DATABASE_URL_FILE" \
  --expect-migration-sha256 2c0a78742657b3b6dada3650a9ac76a8a05ea5a41c10f842ebeebaaadfc1377f

# Same command plus --apply performs it. On success it writes both owner-only
# credential files atomically via .pending files; it never prints the URLs.

# Revoke logins and database CONNECT, reversibly (no state or schema is dropped):
node central/tools/provision-owner-only-store.mjs disable --apply --reason "..." \
  --admin-url-file ... --expect-host ... --expect-database ...
node central/tools/provision-owner-only-store.mjs enable --apply \
  --admin-url-file ... --expect-host ... --expect-database ...

# Canonical rollback (drops owner-only objects/grants; preserves installations):
node central/tools/provision-owner-only-store.mjs rollback --apply \
  --admin-url-file ... --expect-host ... --expect-database ... \
  --expect-rollback-sha256 bb268d138b470166151cf6fbe2e955687720abfcf12110027c249378cbbfa994
```

## What apply does (single transaction)

1. Takes the `pg_try_advisory_xact_lock(87, 88)` target lock and requires
   `current_database()` == `--expect-database`, the canonical base schema present, and
   zero owner-only store objects (a partial state is refused, not guessed).
2. Refuses any pre-existing owner-only role that has SUPERUSER/CREATEDB/CREATEROLE/
   REPLICATION/BYPASSRLS.
3. Applies `migration-owner-only-pilot-store.sql` (starts from `BEGIN; ... COMMIT;`
   exactly as reviewed; the canonical digest is checked when the flag is supplied).
4. Generates two independent 36-byte random base64url passwords, sets them with
   transaction-local `set_config` parameters (never in SQL text), and never prints them.
5. Verifies the contract before COMMIT and only then links both private credential files:
   - all four roles exist; group roles are NOLOGIN; both logins are LOGIN + INHERIT;
     no elevated attributes; no expiry; no role memberships beyond the exact pair
     `ats_owner_only_login -> ats_owner_only_reader` and
     `ats_owner_only_operator_login -> ats_owner_only_operator`;
   - reader login: CONNECT + public USAGE + EXECUTE on `owner_only_pilot_runtime_read`
     only; zero table/view privileges; no TEMPORARY/CREATE;
   - operator login: CONNECT + public USAGE + EXECUTE on
     `owner_only_pilot_lock_installation` only; exactly SELECT+INSERT on
     `owner_only_pilot_state` and SELECT+INSERT+UPDATE on
     `owner_only_pilot_observation`; no other table grants; no read-function EXECUTE;
     no TEMPORARY/CREATE.
6. Any failure -> ROLLBACK and the pending credential files are removed. A committed
   database is not retried: `apply` refuses when the migration is already applied, so a
   lost response must be reconciled with `check` (never blindly re-run).

## Reversible disable

`disable --apply` sets both login roles NOLOGIN and revokes CONNECT on the database from
them. It does not drop roles, tables, states, observations or grants; `enable --apply`
restores CONNECT and LOGIN. `check` reports `loginState: "disabled"` and is still `ok` when
the rest of the contract matches (so do not read a valid disabled state as drift).

## Rollback evidence and re-apply

The `rollback --apply` command runs the reviewed `rollback-owner-only-pilot-store.sql` in
one transaction and verifies the migration state returns to absent and the
`installations` row count is unchanged. It does not DROP login roles (the reviewed
rollback leaves that as an optional manual step). Re-running `apply` after a rollback
recreates the store objects/grants and sets new login credentials (the existing login
roles are retained).

Synthetic PGlite evidence for the delta: `../../evidence/rollback-evidence.json` and
`../../evidence/provisioning-tests.log` (fixture-only; no Neon, no live claims).
