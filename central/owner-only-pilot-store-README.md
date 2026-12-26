# Owner-only pilot runtime store — server-only Neon refreshable design (review only)

Task: runtime-1337 #2 (owner with neon). Local engineering only; migration is **for review only** and
was NOT applied. No live writes, no secrets, no browser state.

## Files

- `migration-owner-only-pilot-store.sql` — PostgreSQL/Neon migration (tables, constraints, immutable
  evidence trigger, least-privilege view, reader role/grant).
- `rollback-owner-only-pilot-store.sql` — reverse of the migration.
- `owner-only-pilot-store.ts` — server-only cache-free loader.
- `owner-only-pilot-store.test.ts` — 13 synthetic store tests.
- `owner_only_pilot_store_operator.py` — OFF-BY-DEFAULT operator rotate/recover/revoke/disable and decision-bound refresh.
- `test_owner_only_pilot_store_operator.py` — 21 operator tests.
- `owner_only_pilot_observation_decision.py` — signed authoritative observation-decision validator + refresh_from_decision (low-level).
- `test_owner_only_pilot_observation_decision.py` — 15 decision refresh tests.
- `migration-owner-only-pilot-observation-decision.sql` (+ rollback) — single-use observation-decision ledger; apply after the base migration.
- `OBSERVATION-DECISION-CONTRACT.md` — decision schema/signature/contract.
- `test-output-store.txt` — captured test output.

## 1. Two distinct layers (required by runtime-1337)

1. **Immutable signed evidence** — `owner_only_pilot_state`. Exact persisted bytes
   `state_bytes` (canonical JSON + trailing LF from the offline issuer), plus
   `state_sha256` = sha256(canonical state minus operatorSignature and revocation) and
   `state_file_sha256` = sha256(state_bytes) (includes LF). Rows are append-only; a trigger
   refuses UPDATE/DELETE. Never mutated for revocation.
2. **Short-lived revocation observability** — `owner_only_pilot_observation`, one row per
   installation: `revoked`, `observed_at`, `fresh_until` (must be > observed_at and
   <= observed_at + 300 s), optional `revoked_at`/`reason`, and the pointer
   `(installation_id, installation_epoch, active_release_digest, state_sha256)` to the
   immutable evidence row. It is NOT part of the operator-signed evidence and is never
   represented as a signature.

The operator Ed25519 signature covers `{schema,authorization,assetBinding,evidence}` — i.e.
state minus `operatorSignature` and `revocation`. The DB-loaded observation supplies the
fresh `revocation` object used by the gate
(`{revoked:false,installationEpoch,activeReleaseDigest,checkedAt: observed_at}`).
A revoked/stale observation produces `null` from the loader, which makes the gate deny with
`guideBase:''`; no revoked state is ever returned.

## 2. Per-request path (act-playback consumer)

`owner-only-pilot-store.ts` exports exactly:

- `OWNER_ONLY_STORE_SELECT` — one SELECT from the least-privilege view.
- `ownerOnlyStoreEnabled()` — true only when `ATS_OWNER_ONLY_STORE==='neon'` and
  `OWNER_ONLY_PILOT_DATABASE_URL` is set.
- `loadOwnerOnlyStateForSession(session, nowMs = Date.now(), query?)` →
  `Promise<OwnerOnlyStoreState | null>`.
- `ownerOnlyStoreStateSha256(state)` — canonical state minus operatorSignature/revocation.
- `ownerOnlyStoreCanonicalJson/ownerOnlyStoreSha256Json` — same canonical form as the gate.
- `resetOwnerOnlyStoreForTests()` — closes the lazy pool only (there is no state cache).

It never throws: any missing context, DB error, absent/duplicate row, cross-installation row,
revocation, stale/future observation, expired authorization, digest mismatch or tampered
bytes → `null`.

The route should await the loader **once per owner-only request** and pass the same returned
state object into both `ownerOnlyGate` calls (guideBase and target). The existing gate then
verifies `operatorSignature` with `verifyOwnerOnlyOperatorSignature` (now excluding
`operatorSignature` and `revocation`), the 15-field scope, and the fresh observation. The
store module itself does no state caching: every request reads the DB.

### SQL filter (matching loader checks)

`OWNER_ONLY_STORE_SELECT` is a single call to the security-definer reader:
`SELECT * FROM owner_only_pilot_runtime_read($1,$2,$3)`. The function has a fixed
`SET search_path = public, pg_temp`, uses no dynamic SQL and is the ONLY runtime entry
point (the reader role has EXECUTE on it, not SELECT on the view or base tables).

The underlying view filters: installation active, current epoch/release equal state,
observation non-revoked; the function adds the session-derived exact
installation_id / installation_epoch / active_release_digest, observed_at <= now+300s,
fresh_until > now, authorization_expires_at > now, row limits/order. View joins on all four
identity columns including state_sha256, so old/replaced state is not joined. No observation
row means no row (fail closed); no positive answer is cached.

Loader also re-checks in JS: id/epoch/release equality, installation_active===true,
revoked===false, observation freshness bounds, authorization_expires_at>now,
sha256(state_bytes)===state_file_sha256, canonical payload digest===state_sha256, schema
strings, scopeSha256, scope identity fields and authorization expiresAt. It then overlays
fresh revocation on a shallow copy (the signed fields are untouched).

## 3. Least privilege

- Runtime connection: `OWNER_ONLY_PILOT_DATABASE_URL` ONLY (separate from `DATABASE_URL`),
  with TLS `ssl:{rejectUnauthorized:true, ca:ATS_DATABASE_CA}`, rejecting ssl query params and
  non-postgres URLs. Pool is lazy, max 2, statement_timeout 5s.
- Migration creates NOLOGIN group `ats_owner_only_reader` + LOGIN role `ats_owner_only_login`,
  grants group membership, CONNECT on current database, USAGE on schema, and EXECUTE on
  `owner_only_pilot_runtime_read` only. Reader has zero base-table/view SELECT and no writes.
  The login role has no password in SQL; set its credential out of band in a secret manager.
- Migration also creates NOLOGIN group `ats_owner_only_operator` + LOGIN role
  `ats_owner_only_operator_login`: USAGE on schema; SELECT+INSERT on
  `owner_only_pilot_state`; SELECT+INSERT+UPDATE on `owner_only_pilot_observation`;
  EXECUTE on the SECURITY DEFINER `owner_only_pilot_lock_installation(text)` row-lock helper;
  CONNECT only. No admin/owner role, no ats_runtime membership, no direct UPDATE on
  `installations` (row locking goes through the definer helper).
- The loader contains no writes: only the single reader-function SELECT. No INSERT/UPDATE/DELETE
  strings.
- Operator mutation uses `OWNER_ONLY_PILOT_OPERATOR_DATABASE_URL` and
  `OWNER_ONLY_PILOT_OPERATOR_ENABLED=1` (off by default), plus the target/TLS pins described
  in section 4. It never falls back to the reader URL and it is never granted to reader.
- No browser secrets, state JSON, cookies or tokens are returned; no state file path at runtime.

## 4. Off-by-default operator rotation/revocation

`owner_only_pilot_store_operator.py` (rewritten for integration-1347):

- Refuses all mutations unless `OWNER_ONLY_PILOT_OPERATOR_ENABLED=1`.
- `rotate(conn, now_epoch, operator_public_key_pem, state_bytes)` verifies the operator Ed25519
  signature and rejects expired/not-yet-valid authorization before any DB insert, requires the
  new state's issuedAt >= current state, locks the installation row `FOR UPDATE`, loads+verifies
  the current observation and state `FOR UPDATE OF o` (active registration, epoch, release,
  state sha/file sha/signature, fresh observation, unexpired auth), rejects an existing
  `state_sha256` (duplicate/revoked/older replay), then INSERT state RETURNING and UPSERT the
  observation pointer with observed_at=now, fresh_until=now+300. One transaction.
- The legacy blind `refresh()` path is retired: calling it raises OperatorError and the old
  `refresh` CLI parser is gone (verified `hasattr(sop, 'REFRESH_SQL')` is false). No path
  can bump `observed_at`/`fresh_until` without consuming a fresh signed authoritative
  decision. `refresh_from_decision(conn=None, now_epoch=..., authority_public_key_pem=...,
  operator_public_key_pem=..., decision_bytes=...)` uses the shared `_conn_for` target/TLS
  pin and `_assert_operator_role` preflight, then delegates to
  `owner_only_pilot_observation_decision.refresh_from_decision`. The decision schema
  `ats.owner-only-pilot-media-observation-decision.v1` binds installation, epoch, release,
  stateSha256, checkedAt/expiresAt (window <=300s) and revoked=false, is verified with the
  pinned authority public key (no private key at runtime), inserted once into
  `owner_only_pilot_observation_decision` (decision_sha256 PK, ON CONFLICT DO NOTHING must
  RETURN one row), then updates the one matching observation with
  fresh_until=min(now+300, expiresAt). Replay/self-restamp, stale/expired decision,
  wrong scope/state, missing authority key, and revoked observation/decision are refused.
  CLI: `refresh-decision --decision --authority-public-key --operator-public-key [--apply]`.
- The ledger is append-only; operator role gets SELECT+INSERT, no DELETE/UPDATE. Operator
  role preflight asserts `ledger_select`/`ledger_insert` true and `ledger_delete` false;
  the runtime reader has no ledger privilege. Apply `migration-owner-only-pilot-observation-decision.sql`
  after the base migration and its rollback before the base rollback.
- `revoke(conn, now_epoch, installation_id, reason)` locks the installation, updates the
  current row to revoked=true + revoked_at + reason + fresh observation window, requires one
  RETURNING row. Evidence is untouched.
- `recover(conn, operator_public_key_pem, state_bytes)` is the lock-out recovery path. It reads
  DB now (`extract(epoch from now())`), validates state/auth schema via
  `validate_state_for_installation` before insert, locks the active installation via the
  SECURITY DEFINER helper, and requires the new state's epoch/release to match that locked
  row. It requires prior state count > 0 (initial install still uses rotate). It never reads
  the prior observation as authority, so a stale/missing observation, expired previous auth
  or epoch change is recoverable. Distinctness: state digest must not exist for installation
  (any epoch), the signed authorization fingerprint (sha256 of canonical authorization
  object, which includes issuedAt/expiresAt) must differ from every prior state, and
  issuedAt must be strictly newer than every prior state. The candidate authorization MUST
  also carry `issuanceId` (lowercase 64-hex); the issuer derives it from the fresh verified
  context: sha256(canonical_bytes({"schema":"ats.owner-only-pilot-media-issuance.v1",
  "context":context_doc_without_contextSignature})). The issuanceId must not equal any prior
  state's issuanceId (or a legacy state's authorization fingerprint); legacy prior states
  without the field remain accepted as history. `authorizationRef` names the immutable
  original owner approval and may repeat across renewal issuances, so supported recovery
  from the same approval is allowed while digest/fingerprint/issuance replay is refused.
  INSERT immutable state + UPSERT observation (revoked=false, now..now+300); prior states
  stay untouched/inert.
- `disable(conn, now_epoch, installation_id, reason)` is non-destructive: it reuses revoke
  semantics (revoked=true, revoked_at/reason + fresh window) and leaves all
  `owner_only_pilot_state` rows/bytes/count unchanged. Same-digest recovery still fails; a
  new distinct authorization may recover.
- All operator writes begin with a same-transaction role preflight: `current_user` must be
  `ats_owner_only_operator_login`, with no privileged attributes, direct memberships exactly
  `ats_owner_only_operator`, required grants present, and dangerous grants absent.
- When applying without an injected connection, operator URL is pinned: requires
  `OWNER_ONLY_PILOT_OPERATOR_DATABASE_URL` plus `OWNER_ONLY_PILOT_OPERATOR_EXPECTED_TARGET`
  (`host:port/dbname`); `sslmode` must be `verify-full` or `verify-ca` and `sslrootcert` must
  be an existing path; post-connect database/address/port and `ssl_in_use` are checked.
  Loopback test-only opt-in: `OWNER_ONLY_PILOT_OPERATOR_ALLOW_LOCAL_INSECURE=1` (disposable
  PGlite socket only; never a remote target). Never falls back to reader URL.
- All operations are one transaction with explicit rollback; `--apply` is required in main.
  psycopg2 is imported only for apply. The old guard SQL template is retired as
  `operator-owner-only-pilot-guard.sql.md` (non-executable); do not run SQL rotation paths.
- Migration/rollback are review artifacts. Rollback runs in one transaction and drops
  view/function/tables/triggers and revokes grants.

## 5. Tests — 13 TS store tests + 21 operator Python tests + 15 observation-decision tests (+ SQL fixtures)

`tests/owner-only-pilot-store-sql.test.ts` adds a SQL-backed PGlite fixture: it applies the real
migration, exercises the reader login function, DB-clock stale/revoked/inactive/wrong-epoch
rejections, replacement, duplicate/immutability, restricted operator lock/privileges, rollback
and re-apply. `tests/fixtures/owner-only-pilot-store-wire-check.py` (with its .mjs server) uses
the PGlite wire protocol and real psycopg2 to run `sop.rotate`, decision-bound
`refresh_from_decision`, `revoke`, `recover`, `disable` as the restricted operator login:
25 checks including signed-decision refresh/replay, stale renewal, revoked-decision refusal,
stale lock-out recovery, distinct-authorization/replay rejection, non-destructive disable,
ledger privilege separation and pinned-connection setup.
`sql-smoke-pglite.mjs` is the smaller standalone smoke from review.

## 5b. Real local PGlite SQL verification

`sql-smoke-pglite.mjs` (run with @electric-sql/pglite; output `sql-smoke-output.txt`) applied the migration in a real local PGlite Postgres engine: created roles/view/function, verified login EXECUTE and no view/base-table privileges, SET ROLE succeeded for the reader function, revoked/stale/inactive observation returned 0 (DB clock), reader could not view or insert, rollback removed all objects, and migration re-applied after rollback. All checks passed.

## 6. Not claimed / remaining

- Migration not applied, no Neon or live verification; neon schema review pending.
- `owner_only_pilot_state` uses plain text/bytea; no extension required. Reader group/login and
  restricted operator group/login are created by the migration; set login passwords out of band.
- The signed-state fixture `signed-state-v3.json` still has synthetic ownerSubject
  `owner-hash-synthetic`; runtime-1337 #1's realistic `owner_hash=sha256(profile.ownerSubject)`
  session must use an operator-issued state for that owner subject (act-playback can use its
  own operator key). Store loader compares only session id/epoch/release.
- No database-level verification of `state_sha256` against `state_bytes` (no pgcrypto in the
  schema); the TS loader verifies both digests at read time, and the operator validates before
  insert. The DB only enforces structural/hex checks and FK consistency.
- No integration edits made to act-playback's worktree; module/interface sent for merge.