# SWARM-1415 ITEM 2 — observation refresh from a newly verified authoritative decision

**Owner:** act-approval · **14:26 ET 2026-12-26** · review-only engineering delta, synthetic fixtures only, no live writes.

## 0. Capability check on current main
- Current main `9ca9cf55` has **no** owner-only pilot store / revocation-observation refresh capability (tree search for pilot/owner-only/revocation/observation returns only unrelated `scripts/ad-to-text-pilot.cjs`; NONE).
- Existing inputs: the prior owner-only pilot store operator (prototype; its `refresh()` only validates a still-fresh current observation and bumps observed_at/fresh_until — a **self-restamp** with no new authority); the renewal-1409 operator base on f040393d (adds operator roles + `owner_only_pilot_lock_installation`, issuanceId recovery).
- **Delta delivered here (new files only):** an operator command that requires a fresh, signed **authoritative observation decision** binding installationId, installationEpoch, activeReleaseDigest, stateSha256, checkedAt/expiresAt; single-use ledger; only public keys at runtime (no private signing keys); cannot clear revocation or touch state evidence.

## 1. Decision document — `ats.owner-only-pilot-media-observation-decision.v1`
JSON object; exact keys (unknown keys refused):

| field | required | rule |
|---|---|---|
| schema | yes | exact `ats.owner-only-pilot-media-observation-decision.v1` |
| installationId | yes | string, trimmed, 1..200 chars; must equal locked installations.id |
| installationEpoch | yes | positive integer; must equal installations.epoch AND evidence/observation installation_epoch |
| activeReleaseDigest | yes | lowercase 64-hex; must equal installations.release_hash / evidence |
| stateSha256 | yes | lowercase 64-hex; canonical state digest (`sha256(canonical_bytes(state minus operatorSignature,revocation))`); must equal current owner_only_pilot_state.state_sha256 == observation.state_sha256 |
| revoked | yes | boolean; must be **false** for refresh (true → explicit revoke path only; never clears revoked) |
| checkedAt | yes | ISO 8601 with timezone |
| expiresAt | yes | ISO 8601 with timezone; `checkedAt <= now < expiresAt`; `0 < expiresAt-checkedAt <= 300 s` |
| decisionSignature | yes | `{algorithm:'Ed25519',keyId:<sha256(DER SPKI) hex>,signature:<base64 64-byte>}` over canonical payload below |
| issuanceId | optional | lowercase 64-hex; same formula as issuer authorization.issuanceId = `sha256(canonical_bytes({schema:'ats.owner-only-pilot-media-issuance.v1', context: context_doc without contextSignature}))` — lets the decision reference the same fresh verified trusted context |
| source | optional | label 1..120 chars |

**Canonical signed payload** = decision object without `decisionSignature`, serialized as
`json.dumps(payload, sort_keys=True, ensure_ascii=False, separators=(',',':'), allow_nan=False).encode('utf-8')`.
**decisionSha256** = sha256 of that payload (the ledger single-use key).
Signature: Ed25519, verified with a pinned authority public key only; keyId must equal sha256(DER SubjectPublicKeyInfo). Unknown key → refuse.

**What makes it 'newly verified authoritative':** the operator supplies only (a) the signed decision document bytes and (b) the pinned authority public key. No operator private key is read or used; no signing occurs at runtime. The decision is produced offline by the authority (owner/issuer side) from the freshly verified trusted context.

## 2. Operator command / interface
Module: `owner_only_pilot_observation_decision.py` (same directory). Python 3; `cryptography` for Ed25519 verify (already required by operator); `psycopg2` only when connecting.

```
python3 owner_only_pilot_observation_decision.py refresh-decision \
  --decision DECISION.json --authority-public-key AUTHORITY.pem \
  --operator-public-key OPERATOR.pem [--apply]
```
- Off by default: requires `OWNER_ONLY_PILOT_OPERATOR_ENABLED=1` and `OWNER_ONLY_PILOT_OPERATOR_DATABASE_URL` (same operator connection as the existing operator; separate from runtime reader).
- Without `--apply`: verifies signature + window and prints the decisionSha256 (plan only, no DB).
- Function API: `refresh_from_decision(conn=None, now_epoch=None, authority_public_key_pem=..., operator_public_key_pem=..., decision_bytes=...)`.
- Exceptions: `DecisionError` (refusal); transaction rolled back on any refusal.

## 3. Atomic apply (one transaction)
1. verify decision signature + schema/time window (pure, public keys only).
2. `SELECT id, epoch, release_hash AS release, active FROM owner_only_pilot_lock_installation(%s)` — lock installation; must be active and match decision epoch/release.
3. `CURRENT_SQL` (same as operator): lock current observation + joined immutable state; verify state canonical/file digests, operator signature, authorization window (`issuedAt <= now < expiresAt`), observation binding, `revoked = false`.
4. verify decision `stateSha256` == current state digest (unknown/stale state refused).
5. `INSERT INTO owner_only_pilot_observation_decision (...) ... ON CONFLICT (decision_sha256) DO NOTHING RETURNING decision_sha256` — must return one row; no row = replay/self-restamp refused.
6. `UPDATE owner_only_pilot_observation SET observed_at=to_timestamp(now), fresh_until=to_timestamp(min(now+300, decision.expiresAt)) WHERE installation_id=... AND installation_epoch=... AND active_release_digest=... AND state_sha256=... AND revoked=false RETURNING installation_id` — exactly one row.
7. commit. Fails → rollback (no partial consume).

**No self-restamps:** legacy `refresh()` (blind time bump, no decision) must not be used for refresh after integration (remove or leave unreachable); every refresh needs a decision that has never been consumed (ledger PK) and is fresh. Replaying the same decision → refused.
**Never clears revocation:** current revoked observation refused; `revoked:true` decision refused. Revocation remains explicit operator `revoke`/`disable`.
**Never writes state evidence/authorization/epoch/release.**

## 4. SQL delta (apply AFTER migration-owner-only-pilot-store.sql on f040393d base)
- `migration-owner-only-pilot-observation-decision.sql`: creates append-only `owner_only_pilot_observation_decision` ledger (PK decision_sha256; FK to owner_only_pilot_state identity; window CHECK; immutability trigger; SELECT+INSERT only to `ats_owner_only_operator`).
- `rollback-owner-only-pilot-observation-decision.sql`: drops trigger/function/table.
- Integration note: existing operator preflight privilege list may be extended with `has_table_privilege(current_user,'owner_only_pilot_observation_decision','SELECT')` & INSERT true, DELETE false. Also add `to_regclass('public.owner_only_pilot_observation_decision')` to the base migration preflight if folded into one migration.

## 5. Alignment with item 1 (renewal-1409, review-release-media) — no conflict
- Issuer's new signed `authorization.issuanceId` formula unchanged and untouched. Decision optionally repeats it as `issuanceId` for the same fresh context notion.
- `recover` remains the path for a new signed authorization (issuanceId, new state_sha, strict newer issuedAt). This refresh only renews the short-lived observation layer for the SAME current state digest; does not alter authorizationRef/issuanceId/state evidence.
- Stated gap: this module is a standalone delta; the integration joins these files with the renewal operator tree.

## 6. Evidence (synthetic, no live)
- `test_owner_only_pilot_observation_decision.py`: 15 unittest cases (happy path; replay; stale; over-window; unknown authority key; tampered signature; unknown state digest; wrong epoch/release; revoked observation; revoked decision; no decision = no self-restamp; expired authorization; unknown extra field; off-by-default; failed update rollback). Run log: `test-output.txt`.
- No live services, no live credentials, no private production keys; test keys are ephemeral in-process.
