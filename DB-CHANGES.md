# Skill 71 run tracking: database changes (Item 26)

Two edits, following this repo's schema convention (schema.ts for fresh
databases, a migration for existing ones). The migration id is **171**:
at the HEAD this build was grounded on, the highest existing migration
id in `src/lib/db/migrations.ts` is `'170'`. If a higher id has landed
by integration time, renumber this one to highest + 1 and keep the name.

## 1. `src/lib/db/schema.ts`: append inside the schema string

```sql
-- Skill 71 run tracking (fix plan Items 24-26). Populated ONLY by event
-- ingestion (src/lib/skill71-runs.ts): the file importer
-- (scripts/import-skill71-runs.ts) and POST /api/skill-runs/ingest.
-- Stores IDs, verdicts, hashes, and score aggregates: never page copy,
-- prompt text, review notes, or credential values.
CREATE TABLE IF NOT EXISTS skill71_runs (
  run_id TEXT PRIMARY KEY,
  page_name TEXT,
  brand_id TEXT,
  client TEXT,
  client_slug TEXT,
  host_shape TEXT,
  run_dir TEXT,
  test_run INTEGER NOT NULL DEFAULT 0,
  overall TEXT NOT NULL DEFAULT 'incomplete',
  review_mode TEXT,
  report_json_path TEXT,
  report_md_path TEXT,
  blocked_stage TEXT,
  started_at TEXT,
  last_event_at TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS skill71_run_stages (
  run_id TEXT NOT NULL REFERENCES skill71_runs(run_id) ON DELETE CASCADE,
  stage TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  receipt_status TEXT,
  closed_at TEXT,
  duration_s REAL,
  scores_summary_json TEXT,
  cost_json TEXT,
  artifact_hashes_json TEXT,
  failures_json TEXT,
  items_json TEXT NOT NULL DEFAULT '{}',
  updated_at TEXT DEFAULT (datetime('now')),
  PRIMARY KEY (run_id, stage)
);

CREATE TABLE IF NOT EXISTS skill71_run_events (
  event_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  emitted_at TEXT NOT NULL,
  source TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  received_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS skill71_ingest_tokens (
  id TEXT PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  client_slug TEXT NOT NULL,
  host_shape TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  revoked_at TEXT
);
```

Indexes for these tables are created by migration 171 (not here), per
the schema.ts rule: an index on a column a migration owns must be created
by that migration, unconditionally, so fresh installs get it too.

## 2. `src/lib/db/migrations.ts`: append one entry to `migrations`

```ts
  {
    id: '171',
    name: 'skill71_run_tracking_tables',
    up: (db) => {
      console.log('[Migration 171] Adding Skill 71 run tracking tables...');
      db.exec(`
        CREATE TABLE IF NOT EXISTS skill71_runs (
          run_id TEXT PRIMARY KEY,
          page_name TEXT,
          brand_id TEXT,
          client TEXT,
          client_slug TEXT,
          host_shape TEXT,
          run_dir TEXT,
          test_run INTEGER NOT NULL DEFAULT 0,
          overall TEXT NOT NULL DEFAULT 'incomplete',
          review_mode TEXT,
          report_json_path TEXT,
          report_md_path TEXT,
          blocked_stage TEXT,
          started_at TEXT,
          last_event_at TEXT,
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
        CREATE TABLE IF NOT EXISTS skill71_run_stages (
          run_id TEXT NOT NULL REFERENCES skill71_runs(run_id) ON DELETE CASCADE,
          stage TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'open',
          receipt_status TEXT,
          closed_at TEXT,
          duration_s REAL,
          scores_summary_json TEXT,
          cost_json TEXT,
          artifact_hashes_json TEXT,
          failures_json TEXT,
          items_json TEXT NOT NULL DEFAULT '{}',
          updated_at TEXT DEFAULT (datetime('now')),
          PRIMARY KEY (run_id, stage)
        );
        CREATE TABLE IF NOT EXISTS skill71_run_events (
          event_id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL,
          event_type TEXT NOT NULL,
          emitted_at TEXT NOT NULL,
          source TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          received_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS skill71_ingest_tokens (
          id TEXT PRIMARY KEY,
          token_hash TEXT NOT NULL UNIQUE,
          client_slug TEXT NOT NULL,
          host_shape TEXT NOT NULL,
          created_at TEXT DEFAULT (datetime('now')),
          revoked_at TEXT
        );
      `);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_skill71_events_run ON skill71_run_events(run_id);`);
      db.exec(`CREATE INDEX IF NOT EXISTS idx_skill71_runs_last_event ON skill71_runs(last_event_at);`);
    }
  },
```

## 3. Seeding an ingest token (operator step, per client install)

The ingest endpoint authenticates per-client bearer tokens. Only the
SHA-256 hash is stored; the token value lives on the client box in its
own secrets, in the file `SKILL71_RUNS_SHIP_TOKEN_FILE` points at.

```sql
-- Generate the token on the client box (openssl rand -hex 32), then:
INSERT INTO skill71_ingest_tokens (id, token_hash, client_slug, host_shape)
VALUES ('<uuid>', '<sha256 hex of the token>', '<client-slug>', 'fleet-hostinger');
```

## Notes

- `src/app/api/skill-runs/ingest/route.ts` authenticates with these
  per-client tokens itself and must **not** be added to
  `src/lib/bearer-required-routes.ts`: the global MC_API_TOKEN layer is a
  different credential for a different caller, and stacking it would make
  client boxes need Trevor's operator token, which they must never hold.
- `GET /api/skill-runs` follows the same posture as `GET
  /api/archify-runs` (board read, no per-route credential check).

---

# F51 — Ultimate Funnel AI data model (Command Center)

Two migrations, appended after 192. **Placeholder ids:** `193` and `194` are
placeholders; the integrator allocates the final ids (highest on main plus one,
in order) after the last merge of main. The bodies are additive or
copy-out/copy-back inside the runner's transaction, so a renumber is harmless.
The read/write model is `src/lib/funnel-runs.ts`; its tests are
`tests/unit/funnel-runs.test.ts`.

## 1. Migration 193 `funnel_runs_projection_tables`

`src/lib/db/schema.ts` and migration 193 declare the same ten tables
column-for-column (schema.ts for fresh databases, migration 193 for existing
ones). Every table carries `company_id` and `location_id`; every query in
`src/lib/funnel-runs.ts` filters on both, so one client can never read or write
another client's (or another location's) data. No table joins or foreign-keys
into `workspaces` or `companies`, so the campaign view never depends on a
seeded workspace row and projections may land in any order. All indexes live
in migration 193 (created unconditionally, so fresh and upgraded databases get
the same set); schema.ts declares no index on these tables.

| Table | Holds | Uniqueness / indexes |
| --- | --- | --- |
| `funnel_runs` | Campaign links: `campaign_run_id`, `run_id`, `campaign_row_id` (`ufa-<run id>`), distinct `funnel_epic_id` and `ad_job_id`, `workspace_id`, `binding_id`, `offer_revision`, `goal`, `working_mode`, `authority` (`box` default, `cloud`), `request_key`, payload hash/JSON, timestamps | PK `(company_id, campaign_run_id)`; unique `idx_funnel_runs_company_row_id` `(company_id, campaign_row_id)`; unique `idx_funnel_runs_company_request_key` `(company_id, request_key)`; `idx_funnel_runs_scope` `(company_id, location_id, run_id)` |
| `funnel_events` | The event log (step, card and named events) stored by the funnel-runs routes: `event_id`, `run_id`, `event_type`, `occurred_at`, `created_at`, step fields, the five optional board fields (`stage`, `stage_state`, `approval_id`, `result_ref`, `origin`) as sent, `payload_sha256`, `payload_json`; `seq INTEGER PRIMARY KEY AUTOINCREMENT` gives arrival order | unique `idx_funnel_events_company_event` `(company_id, event_id)` — two companies with identical event ids stay separate; `idx_funnel_events_scope_run` `(company_id, location_id, run_id, seq)`; `idx_funnel_events_created` `(created_at)` |
| `funnel_observations` | Client ledger observations (F38 `figure` shape): `name`, `value`, `count`, `denominator`, `currency`, `source`, `note`, period, `observed_at` | PK `(company_id, observation_id)`; unique `idx_funnel_observations_key` `(company_id, location_id, run_id, name, period_start, period_end, source)`; `idx_funnel_observations_run` |
| `funnel_decisions` | F44 Decision projection, written once per `decision_id`, with the key columns (`experiment_id`, `page_key`, `idea`, `verdict`, `decided_at`) plus payload | PK `(company_id, decision_id)`; `idx_funnel_decisions_run` `(company_id, location_id, run_id, decided_at)` |
| `funnel_approvals` | Client-scoped projection of an owner approval (the seven frozen `approval_kind` values), `status`, `request_json`, `decided_by_json`, `decided_at`, `decided_in`, `revision` | PK `(company_id, approval_id)`; `idx_funnel_approvals_run` `(company_id, location_id, run_id, status)` |
| `funnel_incidents` | Incident/alert record: fixed `alert_kind` (the five frozen kinds), `state` (`open`, `acknowledged`, `recovered`), `repeat_key`, `first_seen_at`, `last_seen_at`, `page_key`, `line`, `run_id` | PK `(company_id, incident_id)`; unique `idx_funnel_incidents_repeat` `(company_id, repeat_key)` — the key that stops repeats; `idx_funnel_incidents_run` `(company_id, location_id, run_id, state, last_seen_at)` |
| `funnel_report_receipts` | Report delivery receipts (F49 `report` shape): `report_id`, `revision`, `period_start`, `period_end`, `channel`, `recipient_ref`, `delivery_key`, `provider_status`, `text_file`, `corrects_report_id`, payload | PK `(company_id, report_id, revision)`; unique `idx_funnel_report_receipts_delivery` `(company_id, delivery_key)` — a repeated request cannot send twice; `idx_funnel_report_receipts_run` |
| `funnel_destinations` | Destination revisions for the routing read model: `destination_id`, `revision`, `run_id`, `promise_id`, `main_address`, target, `link_version`, `source_precision`, approved default + approval id, approved tags, `default_page_key`, payload | PK `(company_id, destination_id, revision)`; `idx_funnel_destinations_run` `(company_id, location_id, run_id, destination_id, revision)` |
| `funnel_audience_pages` | Each destination revision's audience pages: `page_key`, Convert & Flow `address` (https or null), `rules_json` (the rule sections), `state` (`draft`/`published`/`retired`), `versions_json` (one or two `{version, revision, page_id}`) | PK `(company_id, destination_id, destination_revision, page_key)` — the join from a destination to its pages |
| `funnel_experiments` | Experiment revisions for the active test: `experiment_id`, `revision`, `run_id`, `destination_id`, `page_key` (the scope), `state`, baseline/challenger versions and revisions, `decision_id`, routes, `recovery_status`, payload | PK `(company_id, experiment_id, revision)`; `idx_funnel_experiments_route` `(company_id, location_id, run_id, destination_id, page_key, state)` |

Additive column additions for a database whose funnel tables predate a field
(PRAGMA-guarded, never a rebuild): `funnel_runs.authority` (NOT NULL DEFAULT
`'box'`, CHECK `box|cloud`), `funnel_runs.campaign_row_id` (backfilled to
`ufa-<run_id>` for rows that lack it), and the five board/origin columns on
`funnel_events` (`stage`, `stage_state`, `approval_id`, `result_ref`,
`origin`). No existing client row is deleted or rewritten; `campaigns` and the
Skill 48 ad job identities are untouched. Running the migration twice is a
no-op (all objects are `IF NOT EXISTS`; the backfill only fills NULL/empty
values).

## 2. Migration 194 `approval_kinds_funnel_three`

Follows migration 184's copy-out/copy-back pattern: SQLite cannot widen a
CHECK in place, so `approval_requests` and `launch_approvals` are rebuilt only
when a kind is missing. It adds the three F53 kinds — `traffic_routing`,
`paid_launch`, `report_delivery` — so both tables accept the twelve kinds
(nine from 184 plus these three). Every row, extra local column, index and
trigger is kept; a child table that would lose rows on the rebuild stops the
migration with an error before the drop; the scratch table is removed; a
failure rolls back inside the runner's transaction. Safe to run twice (the
second run finds every kind present and returns before any rebuild).

## 3. Department KPI aggregates are never the client ledger (F51-A2)

The client ledger is `funnel_observations` only, read by `clientLedger()` in
`src/lib/funnel-runs.ts`. The table's `source` CHECK and the module's
`FUNNEL_LEDGER_SOURCES` admit verified sources only
(`verified_event`, `provider`, `crm`, `payment`). Department KPI aggregates in
`kpi_snapshots` and `recommendations` are never read by `clientLedger()` and a
source such as `department_kpi` or `kpi_snapshot` is refused in code and by
the table CHECK.

## 4. Retention for `funnel_events`

`src/lib/jobs/db-retention.ts` prunes `funnel_events` as its sixth table, by
`created_at` age alone, in bounded batches inside the existing time budget.
Default `FUNNEL_EVENTS_RETENTION_DAYS=90` (matches `events`); a row with a
NULL `created_at` never matches. The count is reported as the result field
`deletedFunnelEvents` beside `deleted`, so the existing five-key shape of
`result.deleted` is unchanged for current callers.

## 5. Rollback

Neither migration has a down migration. Rolling back means running the
previous build against the same database: the funnel tables and the widened
CHECK remain in place, unread by the old code, and no data is destroyed. The
kind widening is transactional; a failed run leaves the old table and every row
exactly as they were. The runner wraps each migration (and its `_migrations`
ledger row) in one transaction.

## 6. Tests and pins

- `tests/unit/funnel-runs.test.ts` exercises every table, index, unique key,
  join, migration rollback, kind widening, additive column addition,
  authority handling, the routing read model (including with every workspace
  row deleted), the KPI-vs-ledger rule, and the `funnel_events` retention rule.
- `QC.md` rubric item 7's migration count line is updated for the two new
  migrations (`bash scripts/check-doc-number-drift.sh`).
- Existing suites that hard-code the composed migration count or max id (see
  `tests/unit/council-migration.test.ts` — its own comment says the count
  assertion moves with every migration addition) need those two pinned numbers
  re-derived after integration; they are outside F51's owned paths.

---

# F117 — Command Center pairing with Funnel Studio (CC1)

One additive table beside phase one's F51 tables, touching none of them. The
read/write model is `src/lib/funnel-studio-pair.ts`; its tests are
`tests/unit/funnel-studio-pair.test.ts`.

## 1. Migration 196 `funnel_studio_pairing`

**Placeholder id:** `195` was a placeholder; allocated final id `196` on the
merge with phase one (F53FU1 keeps `195`). The body is additive (`CREATE TABLE IF NOT
EXISTS`), so a renumber is harmless. `src/lib/db/schema.ts` and migration 196
declare the same table column-for-column (schema.ts for fresh databases,
migration 196 for existing ones). Running it twice is a no-op.

| Column | Holds |
| --- | --- |
| `id` | always `1` (CHECK), so one box holds at most one pairing |
| `box_id` | the paired box id returned by the app's `POST /api/pair` |
| `company_id` | the company id returned by the app for that box; the only company a pass names |
| `app_address` | the app's own normalized https address; the pass audience |
| `box_address` | this Command Center's own https public address (from `CC_PUBLIC_URL`) |
| `public_key` | the box's Ed25519 public half, SPKI PEM |
| `paired_at` | the app's pairing time |
| `created_at`, `updated_at` | row times |

No column holds the private half (or any secret): the private key is written
only to a `0600` file beside the database (or `FUNNEL_STUDIO_PRIVATE_KEY_FILE`)
and is never returned by a route, logged or written to SQLite. No existing
table, index or row is changed; no foreign key ties the pairing to a workspace
or company row.

## 2. Tests and pins

- `tests/unit/funnel-studio-pair.test.ts` checks the app's pairing wire shape,
  the pass signature and exact 60-second life, owner-only access, unpaired
  "not connected", no private half in any answer, log or database row, the
  unreachable OpenClaw gateway case, and that migration 196 is additive and
  safe to run twice.
- A suite that hard-codes the composed migration count or max id (see
  `tests/unit/council-migration.test.ts`) needs its pinned number re-derived
  after integration; that file is outside F117's owned paths.

---

# Approval kind `copy`

## 1. Migration 197 `approval_kinds_copy`

Follows migration 194: `approval_requests` and `launch_approvals` are rebuilt
only when their kind CHECK does not know `copy`. Every row, extra local column,
index and trigger is kept, a failure rolls back inside the runner's
transaction, and a second run is a no-op. No down migration: an older build
reads the widened tables unchanged. Tests: `tests/unit/copy-approval-kind.test.ts`.
