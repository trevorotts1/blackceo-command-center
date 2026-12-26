# Retired review-only SQL guard template — NOT EXECUTABLE

Earlier revisions had `operator-owner-only-pilot-guard.sql`, a psql-variable SQL template.
It is intentionally not shipped as executable SQL: a standalone SQL template cannot enforce
the operator Ed25519 signature, authorization distinctness/history rules, restricted-role
preflight, or connection target/TLS pinning that the supported operator path enforces.

Do not recreate or execute it. Use only:

`tools/owner_only_pilot_store_operator.py` — `rotate`, `refresh`, `recover`, `revoke`, `disable`.
The restricted operator login runs every check inside the same transaction; see
`owner-only-pilot-store-README.md` section 4.
