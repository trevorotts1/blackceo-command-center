# Dedicated Neon PostgreSQL for Skill 87

Use one dedicated Neon project and database for the pilot. Choose the region close to the Vercel function region. Keep preview and production projects and credentials separate. Use the Neon Console to confirm the project and branch, the database name, the owner role and both endpoint hostnames before handing the connection details to the bootstrap. The pooled form is the same endpoint ID with `-pooler` appended. The direct form is for provisioning and migrations. The pooled form is for the central app. [Neon connection pooling](https://neon.com/docs/connect/connection-pooling)

## Operator bootstrap

1. Create an empty dedicated database using its intended Neon owner. Use the direct connection string for that database owner. Save only the raw URL, as one line, in a mode `0600` file inside an owner-only private directory. Set `CENTRAL_DIR` to the central project directory and set the five shell variables below to the two private file paths, the two endpoint hostnames and the database name. The runtime path must be new. Keep database credentials out of command arguments, shell history and Vercel build output.
2. Run this command once in the approved provisioning window.

   ```sh
   node "$CENTRAL_DIR/tools/bootstrap-neon.mjs" --apply \
     "$PRIVATE_ADMIN_URL_FILE" "$EXPECTED_DIRECT_HOST" "$EXPECTED_POOLED_HOST" \
     "$EXPECTED_DATABASE" "$PRIVATE_RUNTIME_URL_FILE"
   ```

3. The bootstrap requires a direct Neon endpoint and the exact database owner. It checks for a dedicated empty schema and unused Skill 87 role names. It applies `schema.sql` and `runtime-grants.sql` in one transaction. The SQL-created login inherits `ats_runtime` and has no owner, elevated Neon or schema-creation privileges. The protected `guide_libraries`, `guide_sidecars` and `installations` tables remain read-only to the app. The owner credential stays on the authorized provisioning machine for actions such as registering a signed installation or media release. For the central Node operator tools, supply the direct owner URL through the private process environment with its query stripped, so `core.ts` retains its verified TLS settings. [Neon role behavior](https://neon.com/docs/reference/compatibility)
4. After a successful commit, read the private pooled URL file into the server-only Vercel `DATABASE_URL` secret for the intended environment using the authorized secret mechanism. The file has no URL query options. `src/lib/core.ts` supplies TLS with certificate and hostname validation. Neon uses publicly trusted certificates, so leave `ATS_DATABASE_CA` unset unless an approved environment explicitly needs a different trust bundle. Keep the admin and runtime URLs separate. Complete the independent runtime readiness and authorization checks before pilot access.

If the operator sees an uncertain commit or credential-file promotion error, retain the owner-only `RUNTIME_URL_FILE.pending` beside the target file. Inspect the exact direct database as owner through a read-only catalog session. Confirm the complete Skill 87 schema, `ats_runtime` and `ats_runtime_login` with the intended grants before recovering the pending file as the runtime secret. If the connection is inconclusive, preserve the file and resolve the target state first. If the operator confirms the whole transaction rolled back and both roles are absent, clear that pending file through the private credential procedure before retrying on the empty target. Established databases use the migration path.

## Signed-installation registration (existing database)

Do not run the bootstrap again on a database that already has the Skill 87 schema. On the trusted
provisioning machine use `node --import tsx tools/register.ts readiness --expect-host DIRECT_NEON_HOST --expect-database DATABASE_NAME`
for a read-only target/schema/role-separation check, then `check PACKET --expect-host ... --expect-database ...`
for a read-only full preflight and exact reconciliation, and only when it prints `outcome: "ready"`
and `existing: "absent"` run `add PACKET ...` once. Both target pins are required for every mode:
omitting either blocks with `failures: ["target.unpinned"]` before any database read or write.
`DATABASE_URL` must have an empty query string; `?host=`, `?port=` and SSL query overrides are
rejected before connecting. `rotate` and `suspend` run the same read-only readiness/target/schema/role
check before `BEGIN` and refuse on failure. `add` inserts with `ON CONFLICT DO NOTHING`; a lost
commit response is reconciled by a fresh read-only read (`saved-verified`, `not-committed`,
`conflict` or `unverified`) and is never retried automatically. See `../README.md` for outcomes,
field-label differences and exit codes. Registration uses the distinct owner credential; the
`ats_runtime` role remains SELECT-only on `installations`. The `out/neon/operator/registration_step.py`
helper builds the target-pinned `DATABASE_URL` from an owner-only URL file without echoing it.

## Capacity and backups

Neon currently documents Free allowances of 1 GB of PostgreSQL storage, 100 CU-hours of compute and 5 GB of public transfer per project per month. The plan suspends idle compute and has a six-hour restore history, capped at 1 GB of changes, plus one manual snapshot. Check the actual limits for the selected organization before provisioning. Cold wake and the runtime's connection timeout belong in deferred readiness testing. [Neon plans and limits](https://neon.com/docs/introduction/plans)

Skill 87 stores registration, sessions, encrypted campaign snapshots, operation receipts, rendered fragments, the signed guide index and approved posters and captions in PostgreSQL. Keep approved guide videos in the authorized protected media store. Watch database size, connection saturation, compute hours and transfer. Retention for expired session, launch and upload data limits growth. Keep encrypted, access-controlled logical backups outside the Neon project on the approved backup schedule. Retain the relevant vault key, media key, release pins and rollback credentials in the separate protected recovery store. Verify a restore on an isolated branch during the authorized recovery exercise. [Neon backup and restore](https://neon.com/docs/introduction/plans#instant-restore)

## Later migration or recovery

Use direct endpoints for `pg_dump` and `pg_restore`. Use PostgreSQL client tools at least as new as the source server and compatible with the destination. Keep the source deployment and a protected backup through cutover. Create a new target and bootstrap its own restricted runtime login. For a like-for-like Skill 87 migration, pause writes and capture a data-only logical dump of the source's dedicated `public` schema. Preserve campaign history, operations, registrations, rendered pages and the guide catalog. Expire the temporary request, launch, session and upload state so clients start fresh against the target. Restore using the destination owner and use the same approved vault key so existing encrypted state is readable. [Neon migration guide](https://neon.com/docs/import/migrate-from-neon)

Use owner-only libpq service and password files for these commands. Configure `sslmode=verify-full` and a trusted CA in each direct service entry. Keep the dump, credential files and working directory private. `ats_source_admin` and `ats_destination_admin` are service entries pinned to their respective direct endpoints and dedicated databases.

```sh
PGSERVICEFILE="$PRIVATE_PG_SERVICE_FILE" PGPASSFILE="$PRIVATE_PG_PASSWORD_FILE" PGSERVICE=ats_source_admin \
  pg_dump --format=custom --data-only --schema=public --no-owner --no-acl \
  --exclude-table-data=public.requests --exclude-table-data=public.launches \
  --exclude-table-data=public.sessions --exclude-table-data=public.upload_parts \
  --file="$PRIVATE_ATS_DUMP"
PGSERVICEFILE="$PRIVATE_PG_SERVICE_FILE" PGPASSFILE="$PRIVATE_PG_PASSWORD_FILE" PGSERVICE=ats_destination_admin \
  pg_restore --dbname='service=ats_destination_admin' --single-transaction --exit-on-error \
  --data-only --no-owner --no-acl "$PRIVATE_ATS_DUMP"
```

Before switching the deployment, reconcile table counts, verify scope, approved guide pins, encrypted-record access and runtime privileges in the authorized acceptance phase. Change the Vercel runtime secret and approved release together while writes are paused. Keep the original deployment and database available for rollback. If the destination has accepted writes, reconcile those before reverting. Review any schema version or shared-source migration separately.