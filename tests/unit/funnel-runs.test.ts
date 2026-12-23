/**
 * funnel-runs.test.ts — F51 Command Center data model.
 *
 * Covers the F51 acceptance rows against the REAL migration chain and the one
 * read/write model (src/lib/funnel-runs.ts):
 *   F51-A1  joins, indexes, uniqueness and rollback
 *   F51-A2  department KPI aggregates are never the client ledger
 *   F51-A3  no migration removes existing client data
 *   F51-A4  kind-widening migration (184 pattern), safe twice, no row lost;
 *           two companies with identical event ids stay separate
 *   F51-A5  step event keeps the five board fields + origin exactly as sent;
 *           campaign row id `ufa-<run id>` unique within a company; additive
 *           migration safe to run twice
 *   F51-A6  authority: missing reads 'box', unknown refused, a run stored
 *           before the field existed still reads 'box'
 * plus the routing read model, incidents, approvals, receipts, decisions,
 * observations and the funnel_events retention rule.
 *
 * Run: node --import tsx --import ./tests/setup/no-owner-telegram.ts --import
 *      ./tests/setup/tmp-sandbox.ts --test tests/unit/funnel-runs.test.ts
 */
delete process.env.DISABLE_DB_RETENTION;
delete process.env.FUNNEL_EVENTS_RETENTION_DAYS;
delete process.env.EVENTS_RETENTION_DAYS;
delete process.env.TASK_ACTIVITIES_RETENTION_DAYS;
delete process.env.SSE_EVENT_LOG_RETENTION_DAYS;
delete process.env.STAGE_TIMINGS_RETENTION_DAYS;
delete process.env.SYSTEM_STATUS_SNAPSHOTS_RETENTION_DAYS;
delete process.env.DB_RETENTION_BATCH_SIZE;
delete process.env.DB_RETENTION_BUDGET_SECONDS;

import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import { getDb, queryAll, queryOne, run } from '../../src/lib/db';
import { migrations } from '../../src/lib/db/migrations';
import { runDbRetention } from '../../src/lib/jobs/db-retention';
import {
  FunnelRunsError,
  FUNNEL_ACTIVE_TEST_STATES,
  FUNNEL_ALERT_KINDS,
  FUNNEL_BOARD_FIELDS,
  FUNNEL_LEDGER_SOURCES,
  clientLedger,
  getFunnelApproval,
  getFunnelDecision,
  getFunnelEvent,
  listFunnelDecisions,
  listFunnelEvents,
  listReportReceipts,
  listRunApprovals,
  openAlerts,
  pageRouting,
  readFunnelRun,
  readFunnelRunByRunId,
  recordAlert,
  recordDecision,
  recordFunnelApproval,
  recordFunnelEvent,
  recordObservation,
  recordReportReceipt,
  registerFunnelRun,
  saveDestination,
  saveExperiment,
} from '../../src/lib/funnel-runs';

const db = getDb();

const SCOPE_A = { companyId: 'company-a', locationId: 'location-a' };
const SCOPE_B = { companyId: 'company-b', locationId: 'location-a' };
const SCOPE_A2 = { companyId: 'company-a', locationId: 'location-b' };

const MIG_193 = migrations.find((m) => m.id === '193')!;
const MIG_194 = migrations.find((m) => m.id === '194')!;

const FUNNEL_TABLES = [
  'funnel_runs',
  'funnel_events',
  'funnel_observations',
  'funnel_decisions',
  'funnel_approvals',
  'funnel_incidents',
  'funnel_report_receipts',
  'funnel_destinations',
  'funnel_audience_pages',
  'funnel_experiments',
];

const FUNNEL_INDEXES = [
  'idx_funnel_runs_company_row_id',
  'idx_funnel_runs_company_request_key',
  'idx_funnel_runs_scope',
  'idx_funnel_events_company_event',
  'idx_funnel_events_scope_run',
  'idx_funnel_events_created',
  'idx_funnel_observations_key',
  'idx_funnel_observations_run',
  'idx_funnel_decisions_run',
  'idx_funnel_approvals_run',
  'idx_funnel_incidents_repeat',
  'idx_funnel_incidents_run',
  'idx_funnel_report_receipts_delivery',
  'idx_funnel_report_receipts_run',
  'idx_funnel_destinations_run',
  'idx_funnel_experiments_route',
];

const ROLLBACK = new Error('ROLLBACK_SENTINEL');

/** Run fn inside a transaction that is always rolled back (DB restored). */
function rolledBack(fn: () => void): void {
  try {
    db.transaction(() => {
      fn();
      throw ROLLBACK;
    })();
  } catch (err) {
    if (err !== ROLLBACK) throw err;
  }
}

function columnsOf(handle: Database.Database, table: string): string[] {
  return (handle.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
}

function countWhere(table: string, where: string, params: unknown[]): number {
  return queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, params)?.n ?? 0;
}

function requestRow(handle: Database.Database, requestId: string, kind: string): void {
  handle
    .prepare(
      `INSERT INTO approval_requests (request_id, tenant_id, kind, location_id, action, object_key, plan_sha256,
         title, summary, requested_by, status, expires_at, created_at)
       VALUES (?, 'company-a', ?, 'location-a', 'page.publish', 'page:solo:A', ?, 'Approve the change', 'Plain summary',
         'agent', 'pending', '2099-01-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
    )
    .run(requestId, kind, 'a'.repeat(64));
}

function approvalRow(handle: Database.Database, approvalId: string, kind: string, messageRef: string): void {
  handle
    .prepare(
      `INSERT INTO launch_approvals (approval_id, tenant_id, client_identity_ref, kind, plan_hash, scope,
         expires_at, source_message_ref, created_at)
       VALUES (?, 'company-a', 'owner@example.test', ?, ?, '{}', '2099-01-01T00:00:00Z', ?, '2026-12-01T00:00:00Z')`,
    )
    .run(approvalId, kind, `sha256:${'b'.repeat(64)}`, messageRef);
}

function createLegacyFunnelRuns(handle: Database.Database, authority: 'nullable' | 'absent'): void {
  const authorityColumn = authority === 'nullable' ? 'authority TEXT,' : '';
  handle.exec(`
    DROP TABLE IF EXISTS funnel_runs;
    CREATE TABLE funnel_runs (
      company_id TEXT NOT NULL,
      location_id TEXT NOT NULL,
      campaign_run_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      campaign_row_id TEXT NOT NULL,
      funnel_epic_id TEXT,
      ad_job_id TEXT,
      workspace_id TEXT,
      binding_id TEXT,
      offer_revision INTEGER,
      goal TEXT,
      working_mode TEXT NOT NULL DEFAULT 'do_it_for_me',
      ${authorityColumn}
      request_key TEXT NOT NULL,
      payload_sha256 TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (company_id, campaign_run_id)
    );
  `);
}

function insertLegacyRun(handle: Database.Database, campaignRunId: string, runId: string, authority: string | null, hasAuthority: boolean): void {
  const cols = [
    'company_id', 'location_id', 'campaign_run_id', 'run_id', 'campaign_row_id', 'working_mode', 'request_key',
    'payload_sha256', 'payload_json', ...(hasAuthority ? ['authority'] : []),
  ];
  const vals = [
    'company-a', 'location-a', campaignRunId, runId, `ufa-${runId}`, 'do_it_for_me', `req-${runId}`,
    'legacy-hash', '{}', ...(hasAuthority ? [authority] : []),
  ];
  handle
    .prepare(`INSERT INTO funnel_runs (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`)
    .run(...vals);
}

// ---------------------------------------------------------------------------
// F51-A1 — joins, indexes, uniqueness and rollback
// ---------------------------------------------------------------------------

test('F51-A1: funnel tables, indexes, unique keys, joins and migration rollback', () => {
  for (const table of FUNNEL_TABLES) {
    const cols = columnsOf(db, table);
    assert.ok(cols.includes('company_id'), `${table} carries company_id`);
    assert.ok(cols.includes('location_id'), `${table} carries location_id`);
    assert.deepEqual(queryAll(`PRAGMA foreign_key_list(${table})`, []), [], `${table} has no foreign key to another table`);
  }

  const indexNames = new Set(
    queryAll<{ name: string }>("SELECT name FROM sqlite_master WHERE type='index' AND name LIKE 'idx_funnel_%'", []).map((r) => r.name),
  );
  for (const idx of FUNNEL_INDEXES) assert.ok(indexNames.has(idx), `missing index ${idx}`);

  // schema.ts (fresh databases) and migration 193 (existing databases) agree
  // column-for-column on every funnel table.
  const memory = new Database(':memory:');
  MIG_193.up(memory);
  for (const table of FUNNEL_TABLES) {
    assert.deepEqual(columnsOf(memory, table), columnsOf(db, table), `${table}: schema.ts and migration 193 columns agree`);
  }
  memory.close();

  // Migration rollback: a failed run leaves zero funnel tables and applies
  // cleanly on the retry.
  const rollbackDb = new Database(':memory:');
  assert.throws(
    () =>
      rollbackDb.transaction(() => {
        MIG_193.up(rollbackDb);
        throw new Error('simulated interruption');
      })(),
    /simulated interruption/,
  );
  assert.equal(
    (rollbackDb.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name LIKE 'funnel_%'").get() as { n: number }).n,
    0,
    'a failed migration leaves no funnel table behind',
  );
  MIG_193.up(rollbackDb);
  assert.equal(
    (rollbackDb.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name LIKE 'funnel_%'").get() as { n: number }).n,
    FUNNEL_TABLES.length,
    'the retry applies cleanly',
  );
  rollbackDb.close();

  // Uniqueness: campaign links replay by request_key, conflict on a changed
  // payload, and the `ufa-<run id>` row id is unique within a company.
  const first = registerFunnelRun(SCOPE_A, { run_id: 'run-a1-1', request_key: 'req-a1-1', ad_job_id: 'job-48-1', funnel_epic_id: 'epic-1' });
  assert.equal(first.ok, true);
  if (first.ok) {
    assert.equal(first.replayed, false);
    assert.equal(first.value.campaign_row_id, 'ufa-run-a1-1');
    assert.equal(first.value.ad_job_id, 'job-48-1');
    assert.equal(first.value.funnel_epic_id, 'epic-1');
  }
  const replay = registerFunnelRun(SCOPE_A, { run_id: 'run-a1-1', request_key: 'req-a1-1', ad_job_id: 'job-48-1', funnel_epic_id: 'epic-1' });
  assert.equal(replay.ok, true);
  if (replay.ok) assert.equal(replay.replayed, true);
  const changed = registerFunnelRun(SCOPE_A, { run_id: 'run-a1-1', request_key: 'req-a1-1', ad_job_id: 'job-48-2', funnel_epic_id: 'epic-1' });
  assert.equal(changed.ok, false);
  if (!changed.ok) assert.equal(changed.error, 'conflict');
  const secondKeySameRun = registerFunnelRun(SCOPE_A, { run_id: 'run-a1-1', request_key: 'req-a1-2' });
  assert.equal(secondKeySameRun.ok, false);
  if (!secondKeySameRun.ok) assert.equal(secondKeySameRun.error, 'conflict');
  assert.equal(countWhere('funnel_runs', 'company_id = ? AND campaign_row_id = ?', [SCOPE_A.companyId, 'ufa-run-a1-1']), 1);

  // Joins: one destination revision joins its pages; versions beyond two are refused.
  const good = saveDestination(SCOPE_A, {
    destination_id: 'dest-a1',
    revision: 1,
    run_id: 'run-a1-1',
    target: { kind: 'page', ref: 'https://example.test/a1' },
    source_precision: 'ad',
    approved_default: { target: { kind: 'page', ref: 'https://example.test/a1-default' }, approval_id: null },
    default_page_key: 'p1',
    pages: [
      { page_key: 'p1', address: 'https://example.test/p1', rules: { audience_tag: 'solo' }, state: 'published', versions: [{ version: 'A', revision: 1, page_id: 'page-1' }] },
    ],
  });
  assert.equal(good.ok, true);
  if (good.ok) assert.equal(good.replayed, false);
  const goodReplay = saveDestination(SCOPE_A, {
    destination_id: 'dest-a1',
    revision: 1,
    run_id: 'run-a1-1',
    target: { kind: 'page', ref: 'https://example.test/a1' },
    source_precision: 'ad',
    approved_default: { target: { kind: 'page', ref: 'https://example.test/a1-default' }, approval_id: null },
    default_page_key: 'p1',
    pages: [
      { page_key: 'p1', address: 'https://example.test/p1', rules: { audience_tag: 'solo' }, state: 'published', versions: [{ version: 'A', revision: 1, page_id: 'page-1' }] },
    ],
  });
  assert.equal(goodReplay.ok, true);
  if (goodReplay.ok) assert.equal(goodReplay.replayed, true);
  assert.equal(countWhere('funnel_audience_pages', 'company_id = ? AND destination_id = ?', [SCOPE_A.companyId, 'dest-a1']), 1);

  const tooManyVersions = saveDestination(SCOPE_A, {
    destination_id: 'dest-a1-bad',
    revision: 1,
    run_id: 'run-a1-1',
    target: { kind: 'page', ref: 'https://example.test/a1' },
    source_precision: 'ad',
    approved_default: { target: { kind: 'page', ref: 'https://example.test/a1-default' }, approval_id: null },
    pages: [
      {
        page_key: 'p1',
        address: 'https://example.test/p1',
        rules: {},
        state: 'published',
        versions: [
          { version: 'A', revision: 1, page_id: null },
          { version: 'B', revision: 2, page_id: null },
          { version: 'A', revision: 3, page_id: null },
        ],
      },
    ],
  });
  assert.equal(tooManyVersions.ok, false);
  if (!tooManyVersions.ok) assert.equal(tooManyVersions.error, 'invalid_input');

  // Missing scope is refused before any SQL runs.
  assert.throws(
    () => readFunnelRun({ companyId: '', locationId: 'location-a' }, 'run-a1-1'),
    (err: unknown) => err instanceof FunnelRunsError && err.code === 'missing_scope',
  );
});

// ---------------------------------------------------------------------------
// F51-A2 — department KPI aggregates cannot be the client ledger
// ---------------------------------------------------------------------------

test('F51-A2: department KPI aggregates cannot be used as the client ledger', () => {
  const runId = 'run-ledger-1';
  const seenAt = '2026-12-22T12:00:00Z';
  const first = recordObservation(SCOPE_A, {
    run_id: runId, name: 'sign_ups', value: 12, count: 12, denominator: 400, currency: null,
    source: 'verified_event', note: 'one event owner', observed_at: seenAt,
  });
  assert.equal(first.ok, true);
  if (first.ok) assert.equal(first.replayed, false);
  const second = recordObservation(SCOPE_A, {
    run_id: runId, name: 'spend', value: 50.25, count: null, denominator: null, currency: 'USD',
    source: 'payment', observed_at: seenAt,
  });
  assert.equal(second.ok, true);

  // A department KPI aggregate is refused in code and by the table CHECK.
  const refused = recordObservation(SCOPE_A, { run_id: runId, name: 'department_kpi', value: 999, source: 'department_kpi' });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.error, 'invalid_source');
  assert.throws(
    () =>
      run(
        `INSERT INTO funnel_observations (company_id, location_id, observation_id, run_id, name, source, observed_at)
         VALUES (?, ?, 'obs-bad', ?, 'kpi', 'kpi_snapshot', ?)`,
        [SCOPE_A.companyId, SCOPE_A.locationId, runId, seenAt],
      ),
    /CHECK constraint/,
  );

  // Even with department KPI rows in the database, the ledger shows only the
  // verified observations.
  run(
    `INSERT INTO kpi_snapshots (id, department_id, kpi_id, kpi_name, value, unit, snapshot_date)
     VALUES ('kpi-f51', 'marketing', 'kpi-lead', 'Department KPI', 1234, 'count', '2026-12-22')`,
  );
  run(
    `INSERT INTO recommendations (id, department_id, category, title, description)
     VALUES ('rec-f51', 'marketing', 'do-more', 'Department KPI aggregate', 'Internal summary only')`,
  );
  const ledger = clientLedger(SCOPE_A, runId);
  assert.deepEqual(ledger.map((f) => f.name), ['sign_ups', 'spend']);
  assert.equal(ledger[0].value, 12);
  assert.equal(ledger[0].denominator, 400);
  assert.ok(ledger.every((f) => (FUNNEL_LEDGER_SOURCES as readonly string[]).includes(f.source)));
  assert.ok(!settledValues(ledger).includes(1234), 'the KPI snapshot value never enters the ledger');
  assert.ok(!(FUNNEL_LEDGER_SOURCES as readonly string[]).includes('department_kpi'));

  // A replay of the same observation is not counted twice; a correction keeps
  // one row with the new number.
  const replay = recordObservation(SCOPE_A, {
    run_id: runId, name: 'sign_ups', value: 12, count: 12, denominator: 400, currency: null,
    source: 'verified_event', note: 'one event owner', observed_at: seenAt,
  });
  assert.equal(replay.ok, true);
  if (replay.ok) assert.equal(replay.replayed, true);
  assert.equal(countWhere('funnel_observations', 'company_id = ? AND run_id = ? AND name = ?', [SCOPE_A.companyId, runId, 'sign_ups']), 1);
  const corrected = recordObservation(SCOPE_A, {
    run_id: runId, name: 'sign_ups', value: 13, count: 13, denominator: 400, currency: null,
    source: 'verified_event', note: 'one event owner', observed_at: seenAt,
  });
  assert.equal(corrected.ok, true);
  if (corrected.ok) assert.equal(corrected.replayed, false);
  assert.equal(countWhere('funnel_observations', 'company_id = ? AND run_id = ? AND name = ?', [SCOPE_A.companyId, runId, 'sign_ups']), 1);
  assert.equal(clientLedger(SCOPE_A, runId)[0].value, 13);

  // Another company or another location sees nothing.
  assert.deepEqual(clientLedger(SCOPE_B, runId), []);
  assert.deepEqual(clientLedger(SCOPE_A2, runId), []);
});

function settledValues(ledger: Array<{ value: number | null }>): number[] {
  return ledger.map((f) => f.value).filter((v): v is number => typeof v === 'number');
}

// ---------------------------------------------------------------------------
// F51-A3 — no migration removes existing client data
// ---------------------------------------------------------------------------

test('F51-A3: no migration removes existing client data (approvals, ad job identity, funnel rows)', () => {
  const memory = new Database(':memory:');
  memory.pragma('foreign_keys = ON');
  for (const id of ['177', '179', '181', '184']) migrations.find((m) => m.id === id)!.up(memory);
  memory.exec(`
    CREATE TABLE campaigns (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      description TEXT,
      status TEXT DEFAULT 'planning',
      department_ids TEXT,
      start_date TEXT,
      target_date TEXT,
      workspace_id TEXT,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
  `);
  memory.prepare(`INSERT INTO campaigns (id, name) VALUES ('job-skill48-001', 'Skill 48 ad job')`).run();
  memory
    .prepare(
      `INSERT INTO approval_requests (request_id, tenant_id, kind, location_id, action, object_key, plan_sha256,
         title, summary, requested_by, status, expires_at, created_at)
       VALUES ('keep-req-1', 'company-a', 'publish', 'location-a', 'page.publish', 'page:solo:A', ?,
         'Keep me', 'Existing request', 'agent', 'approved', '2099-01-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
    )
    .run('a'.repeat(64));
  memory
    .prepare(
      `INSERT INTO launch_approvals (approval_id, tenant_id, client_identity_ref, kind, plan_hash, scope,
         expires_at, source_message_ref, created_at)
       VALUES ('keep-appr-1', 'company-a', 'owner@example.test', 'publish', ?, '{}', '2099-01-01T00:00:00Z', 'msg-1', '2026-12-01T00:00:00Z')`,
    )
    .run(`sha256:${'b'.repeat(64)}`);

  const campaignsSqlBefore = (memory.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='campaigns'").get() as { sql: string }).sql;
  const requestsBefore = memory.prepare('SELECT * FROM approval_requests ORDER BY request_id').all();
  const approvalsBefore = memory.prepare('SELECT * FROM launch_approvals ORDER BY approval_id').all();

  MIG_193.up(memory);
  MIG_194.up(memory);
  MIG_193.up(memory);
  MIG_194.up(memory);

  assert.deepEqual(memory.prepare('SELECT * FROM approval_requests ORDER BY request_id').all(), requestsBefore, 'approval_requests rows unchanged');
  assert.deepEqual(memory.prepare('SELECT * FROM launch_approvals ORDER BY approval_id').all(), approvalsBefore, 'launch_approvals rows unchanged');
  assert.equal(
    (memory.prepare("SELECT name FROM campaigns WHERE id = 'job-skill48-001'").get() as { name: string }).name,
    'Skill 48 ad job',
    'the existing ad job identity is unchanged',
  );
  assert.equal(
    (memory.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='campaigns'").get() as { sql: string }).sql,
    campaignsSqlBefore,
    'the campaigns table is untouched',
  );

  // A failing run of both migrations rolls back completely: the seeded rows
  // and the old table shapes are exactly as before.
  const failing = new Database(':memory:');
  for (const id of ['177', '179', '181', '184']) migrations.find((m) => m.id === id)!.up(failing);
  failing
    .prepare(
      `INSERT INTO approval_requests (request_id, tenant_id, kind, location_id, action, object_key, plan_sha256,
         title, summary, requested_by, expires_at, created_at)
       VALUES ('keep-req-2', 'company-a', 'publish', 'location-a', 'page.publish', 'page:solo:A', ?, 'T', 'S', 'agent', '2099-01-01T00:00:00Z', '2026-12-01T00:00:00Z')`,
    )
    .run('c'.repeat(64));
  assert.throws(
    () =>
      failing.transaction(() => {
        MIG_193.up(failing);
        MIG_194.up(failing);
        throw new Error('simulated interruption');
      })(),
    /simulated interruption/,
  );
  assert.equal(
    (failing.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name LIKE 'funnel_%'").get() as { n: number }).n,
    0,
  );
  assert.equal((failing.prepare("SELECT COUNT(*) AS n FROM approval_requests WHERE request_id = 'keep-req-2'").get() as { n: number }).n, 1);
  const ddlAfterFailure = (failing.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='approval_requests'").get() as { sql: string }).sql;
  assert.ok(!ddlAfterFailure.includes("'traffic_routing'"), 'the widening rolled back with the failed run');
  failing.close();
  memory.close();
});

// ---------------------------------------------------------------------------
// F51-A4 — kind-widening migration + event ids separated by company
// ---------------------------------------------------------------------------

test('F51-A4: kind-widening migration follows 184, is safe twice, loses no row; event ids stay per company', () => {
  const memory = new Database(':memory:');
  memory.pragma('foreign_keys = ON');
  for (const id of ['177', '179', '181', '184']) migrations.find((m) => m.id === id)!.up(memory);
  requestRow(memory, 'req-before-1', 'publish');
  requestRow(memory, 'req-before-2', 'qc_session');
  approvalRow(memory, 'appr-before-1', 'publish', 'msg-before-1');
  approvalRow(memory, 'appr-before-2', 'qc_session', 'msg-before-2');

  const beforeRequestsDdl = (memory.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='approval_requests'").get() as { sql: string }).sql;
  assert.ok(!beforeRequestsDdl.includes("'traffic_routing'"), 'precondition: tables do not yet accept the three funnel kinds');
  assert.throws(() => requestRow(memory, 'req-refused', 'traffic_routing'), /CHECK constraint/);
  assert.throws(() => approvalRow(memory, 'appr-refused', 'traffic_routing', 'msg-refused'), /CHECK constraint/);
  const requestsBefore = memory.prepare('SELECT * FROM approval_requests ORDER BY request_id').all();
  const approvalsBefore = memory.prepare('SELECT * FROM launch_approvals ORDER BY approval_id').all();

  MIG_194.up(memory);
  MIG_194.up(memory); // safe to run twice

  for (const table of ['approval_requests', 'launch_approvals']) {
    const ddl = (memory.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='${table}'`).get() as { sql: string }).sql;
    for (const kind of ['traffic_routing', 'paid_launch', 'report_delivery']) {
      assert.ok(ddl.includes(`'${kind}'`), `${table} accepts ${kind}`);
    }
  }
  assert.deepEqual(memory.prepare('SELECT * FROM approval_requests ORDER BY request_id').all(), requestsBefore, 'no approval_requests row lost');
  assert.deepEqual(memory.prepare('SELECT * FROM launch_approvals ORDER BY approval_id').all(), approvalsBefore, 'no launch_approvals row lost');

  // The three new kinds insert into both tables; a bogus kind is still refused.
  for (const kind of ['traffic_routing', 'paid_launch', 'report_delivery']) {
    requestRow(memory, `req-new-${kind}`, kind);
    approvalRow(memory, `appr-new-${kind}`, kind, `msg-new-${kind}`);
  }
  assert.throws(() => requestRow(memory, 'req-bogus', 'bogus_kind'), /CHECK constraint/);
  assert.throws(() => approvalRow(memory, 'appr-bogus', 'bogus_kind', 'msg-bogus'), /CHECK constraint/);

  // The launch_approvals no-delete / revoke-only guards survive the rebuild.
  assert.throws(() => memory.prepare("DELETE FROM launch_approvals WHERE approval_id = 'appr-before-1'").run(), /never deleted/);
  assert.throws(
    () => memory.prepare("UPDATE launch_approvals SET scope = '{\"x\":1}' WHERE approval_id = 'appr-before-1'").run(),
    /immutable except revoke/,
  );
  assert.doesNotThrow(() => memory.prepare("UPDATE launch_approvals SET revoked = 1 WHERE approval_id = 'appr-before-1'").run(), 'a 0 -> 1 revoke is still allowed');

  // Recreated indexes exist and no scratch table is left behind.
  const idx = new Set((memory.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as { name: string }[]).map((r) => r.name));
  for (const name of ['idx_approval_requests_status', 'idx_approval_requests_plan', 'idx_launch_approvals_plan']) {
    assert.ok(idx.has(name), `missing recreated index ${name}`);
  }
  assert.equal(
    (memory.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name LIKE '%scratch%'").get() as { n: number }).n,
    0,
    'no scratch table remains',
  );
  memory.close();

  // Failure rollback: a throw after the widening leaves the old CHECK and rows.
  const failing = new Database(':memory:');
  for (const id of ['177', '179', '181', '184']) migrations.find((m) => m.id === id)!.up(failing);
  requestRow(failing, 'fail-req-1', 'publish');
  assert.throws(
    () =>
      failing.transaction(() => {
        MIG_194.up(failing);
        throw new Error('simulated interruption');
      })(),
    /simulated interruption/,
  );
  const ddlAfter = (failing.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='approval_requests'").get() as { sql: string }).sql;
  assert.ok(!ddlAfter.includes("'traffic_routing'"), 'widening rolled back');
  assert.equal((failing.prepare("SELECT COUNT(*) AS n FROM approval_requests WHERE request_id = 'fail-req-1'").get() as { n: number }).n, 1);
  failing.close();

  // Two companies with identical event ids stay separate (company_id, event_id).
  const eventA = { event_id: 'shared-event-1', run_id: 'run-cross-a', event_type: 'mode', occurred_at: '2026-12-22T14:30:00Z', body: { working_mode: 'drive_it_myself' } };
  const eventB = { event_id: 'shared-event-1', run_id: 'run-cross-b', event_type: 'mode', occurred_at: '2026-12-22T14:30:00Z', body: { working_mode: 'do_it_for_me' } };
  const storedA = recordFunnelEvent(SCOPE_A, eventA);
  const storedB = recordFunnelEvent(SCOPE_B, eventB);
  assert.equal(storedA.ok, true);
  assert.equal(storedB.ok, true);
  assert.equal(countWhere('funnel_events', 'event_id = ?', ['shared-event-1']), 2, 'one row per company for the same event id');
  assert.deepEqual(getFunnelEvent(SCOPE_A, 'shared-event-1'), eventA);
  assert.deepEqual(getFunnelEvent(SCOPE_B, 'shared-event-1'), eventB);
  const replayA = recordFunnelEvent(SCOPE_A, eventA);
  assert.equal(replayA.ok, true);
  if (replayA.ok) assert.equal(replayA.replayed, true);
  const conflictA = recordFunnelEvent(SCOPE_A, { ...eventA, body: { working_mode: 'do_it_for_me' } });
  assert.equal(conflictA.ok, false);
  if (!conflictA.ok) assert.equal(conflictA.error, 'conflict');
  assert.equal(countWhere('funnel_events', 'event_id = ?', ['shared-event-1']), 2);
});

// ---------------------------------------------------------------------------
// F51-A5 — step event board fields + origin, campaign row id, additive migration
// ---------------------------------------------------------------------------

test('F51-A5: step event keeps board fields and origin as sent; campaign row id unique per company; migration additive twice', () => {
  const registered = registerFunnelRun(SCOPE_A, { run_id: 'run-step-1', request_key: 'req-step-1' });
  assert.equal(registered.ok, true);
  if (registered.ok) assert.equal(registered.value.campaign_row_id, 'ufa-run-step-1');

  const stepEvent = {
    event_id: 'evt-step-1',
    run_id: 'run-step-1',
    event_type: 'step',
    occurred_at: '2026-12-22T14:30:00Z',
    step: 'page.design',
    state: 'now',
    line: 'Designing the page.',
    stage: 'pages',
    stage_state: 'waiting_on_owner',
    approval_id: 'approval-1',
    result_ref: 'runs/run-step-1/look.json',
    origin: { door: 'chat', ref: 'message-42' },
    links: { ad_job_id: 'job-48-1' },
  };
  const stored = recordFunnelEvent(SCOPE_A, stepEvent);
  assert.equal(stored.ok, true);
  if (stored.ok) assert.equal(stored.replayed, false);
  assert.deepEqual(getFunnelEvent(SCOPE_A, 'evt-step-1'), stepEvent, 'the stored step event reads back exactly as sent');

  const raw = queryOne<Record<string, unknown>>(
    `SELECT stage, stage_state, approval_id, result_ref, origin, step, state, line FROM funnel_events
      WHERE company_id = ? AND event_id = 'evt-step-1'`,
    [SCOPE_A.companyId],
  )!;
  assert.equal(raw.stage, 'pages');
  assert.equal(raw.stage_state, 'waiting_on_owner');
  assert.equal(raw.approval_id, 'approval-1');
  assert.equal(raw.result_ref, 'runs/run-step-1/look.json');
  assert.deepEqual(JSON.parse(String(raw.origin)), { door: 'chat', ref: 'message-42' });
  assert.deepEqual(FUNNEL_BOARD_FIELDS, ['stage', 'stage_state', 'approval_id', 'result_ref', 'origin']);

  // A step event with none of the optional fields keeps null columns and reads
  // back without them.
  const plainStep = {
    event_id: 'evt-step-2', run_id: 'run-step-1', event_type: 'step', occurred_at: '2026-12-22T14:31:00Z',
    step: 'page.words', state: 'done', line: 'Writing the page.',
  };
  assert.equal(recordFunnelEvent(SCOPE_A, plainStep).ok, true);
  assert.deepEqual(getFunnelEvent(SCOPE_A, 'evt-step-2'), plainStep);
  const rawPlain = queryOne<Record<string, unknown>>(
    `SELECT stage, stage_state, approval_id, result_ref, origin FROM funnel_events WHERE company_id = ? AND event_id = 'evt-step-2'`,
    [SCOPE_A.companyId],
  )!;
  assert.deepEqual(rawPlain, { stage: null, stage_state: null, approval_id: null, result_ref: null, origin: null });

  // Ordering and the `after` cursor.
  const cardEvent = {
    event_id: 'evt-card-1', run_id: 'run-step-1', event_type: 'card', occurred_at: '2026-12-22T14:32:00Z',
    card_kind: 'page', state: 'draft', title: 'Draft page', record: { kind: 'page', id: 'page-1', revision: 1 },
    content: { text: 'The draft is ready.' }, next_actions: [],
  };
  assert.equal(recordFunnelEvent(SCOPE_A, cardEvent).ok, true);
  const listed = listFunnelEvents(SCOPE_A, 'run-step-1');
  assert.deepEqual(listed.map((e) => e.event_id), ['evt-step-1', 'evt-step-2', 'evt-card-1']);
  assert.deepEqual(listFunnelEvents(SCOPE_A, 'run-step-1', { after: 'evt-step-1' }).map((e) => e.event_id), ['evt-step-2', 'evt-card-1']);
  assert.deepEqual(listFunnelEvents(SCOPE_A, 'run-step-1', { after: 'unknown-id' }).map((e) => e.event_id), ['evt-step-1', 'evt-step-2', 'evt-card-1']);
  assert.deepEqual(getFunnelEvent(SCOPE_A, 'evt-card-1'), cardEvent, 'card state is kept in the event, not overlaid by the step state column');

  // Replay is free; changed content for the same event id is a conflict.
  const stepReplay = recordFunnelEvent(SCOPE_A, stepEvent);
  assert.equal(stepReplay.ok, true);
  if (stepReplay.ok) assert.equal(stepReplay.replayed, true);
  const stepConflict = recordFunnelEvent(SCOPE_A, { ...stepEvent, approval_id: 'approval-2' });
  assert.equal(stepConflict.ok, false);
  if (!stepConflict.ok) assert.equal(stepConflict.error, 'conflict');
  assert.equal(countWhere('funnel_events', 'company_id = ? AND event_id = ?', [SCOPE_A.companyId, 'evt-step-1']), 1);

  // The campaign row id `ufa-<run id>` is unique within a company, and another
  // company may register the same run id separately.
  const sameCompanyOtherKey = registerFunnelRun(SCOPE_A, { run_id: 'run-step-1', request_key: 'req-step-other' });
  assert.equal(sameCompanyOtherKey.ok, false);
  if (!sameCompanyOtherKey.ok) assert.equal(sameCompanyOtherKey.error, 'conflict');
  const otherCompany = registerFunnelRun(SCOPE_B, { run_id: 'run-step-1', request_key: 'req-step-1' });
  assert.equal(otherCompany.ok, true);
  if (otherCompany.ok) assert.equal(otherCompany.value.campaign_row_id, 'ufa-run-step-1');
  assert.equal(countWhere('funnel_runs', 'company_id = ? AND campaign_row_id = ?', [SCOPE_A.companyId, 'ufa-run-step-1']), 1);
  assert.equal(countWhere('funnel_runs', 'campaign_row_id = ?', ['ufa-run-step-1']), 2);

  // The migration adds the board fields, origin, authority and campaign row id
  // additively to tables that predate them, and a second run changes nothing.
  const legacy = new Database(':memory:');
  legacy.exec(`
    CREATE TABLE funnel_runs (
      company_id TEXT NOT NULL, location_id TEXT NOT NULL, campaign_run_id TEXT NOT NULL, run_id TEXT NOT NULL,
      funnel_epic_id TEXT, ad_job_id TEXT, workspace_id TEXT, binding_id TEXT, offer_revision INTEGER, goal TEXT,
      working_mode TEXT NOT NULL DEFAULT 'do_it_for_me', request_key TEXT NOT NULL, payload_sha256 TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (company_id, campaign_run_id)
    );
    CREATE TABLE funnel_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, company_id TEXT NOT NULL, location_id TEXT NOT NULL, event_id TEXT NOT NULL,
      run_id TEXT NOT NULL, event_type TEXT NOT NULL, occurred_at TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT (datetime('now')),
      step TEXT, state TEXT, line TEXT, command_id TEXT, command_outcome TEXT, payload_sha256 TEXT NOT NULL, payload_json TEXT NOT NULL
    );
  `);
  legacy
    .prepare(
      `INSERT INTO funnel_runs (company_id, location_id, campaign_run_id, run_id, working_mode, request_key, payload_sha256, payload_json)
       VALUES ('company-a', 'location-a', 'legacy-camp-1', 'legacy-run-1', 'do_it_for_me', 'req-legacy-run-1', 'legacy-hash', '{}')`,
    )
    .run();
  legacy
    .prepare(
      `INSERT INTO funnel_events (company_id, location_id, event_id, run_id, event_type, occurred_at, payload_sha256, payload_json)
       VALUES ('company-a', 'location-a', 'legacy-event-1', 'legacy-run-1', 'step', '2026-12-01T00:00:00Z', 'h', '{}')`,
    )
    .run();

  MIG_193.up(legacy);
  MIG_193.up(legacy); // additive and safe to run twice

  const runCols = columnsOf(legacy, 'funnel_runs');
  for (const col of ['authority', 'campaign_row_id']) assert.ok(runCols.includes(col), `migration adds funnel_runs.${col}`);
  const eventCols = columnsOf(legacy, 'funnel_events');
  for (const col of ['stage', 'stage_state', 'approval_id', 'result_ref', 'origin']) {
    assert.ok(eventCols.includes(col), `migration adds funnel_events.${col}`);
  }
  const legacyRun = legacy.prepare("SELECT * FROM funnel_runs WHERE campaign_run_id = 'legacy-camp-1'").get() as Record<string, unknown>;
  assert.equal(legacyRun.campaign_row_id, 'ufa-legacy-run-1', 'the campaign row id is backfilled for a pre-existing run');
  assert.equal(legacyRun.authority, 'box');
  assert.equal(legacyRun.request_key, 'req-legacy-run-1');
  assert.equal((legacy.prepare("SELECT COUNT(*) AS n FROM funnel_events WHERE event_id = 'legacy-event-1'").get() as { n: number }).n, 1);
  const legacyEvent = legacy.prepare("SELECT * FROM funnel_events WHERE event_id = 'legacy-event-1'").get() as Record<string, unknown>;
  assert.equal(legacyEvent.stage, null);
  assert.equal(legacyEvent.origin, null);
  legacy.close();
});

// ---------------------------------------------------------------------------
// F51-A6 — run authority: box default, cloud allowed, unknown refused
// ---------------------------------------------------------------------------

test('F51-A6: authority reads as box when missing, unknown is refused, a pre-field run reads as box', () => {
  const plain = registerFunnelRun(SCOPE_A, { run_id: 'run-auth-default', request_key: 'req-auth-default' });
  assert.equal(plain.ok, true);
  if (plain.ok) assert.equal(plain.value.authority, 'box');
  assert.equal(readFunnelRun(SCOPE_A, 'run-auth-default')?.authority, 'box');
  assert.equal(readFunnelRunByRunId(SCOPE_A, 'run-auth-default')?.authority, 'box');

  const cloud = registerFunnelRun(SCOPE_A, { run_id: 'run-auth-cloud', request_key: 'req-auth-cloud', authority: 'cloud' });
  assert.equal(cloud.ok, true);
  if (cloud.ok) assert.equal(cloud.value.authority, 'cloud');
  assert.equal(readFunnelRun(SCOPE_A, 'run-auth-cloud')?.authority, 'cloud');

  const box = registerFunnelRun(SCOPE_A, { run_id: 'run-auth-box', request_key: 'req-auth-box', authority: 'box' });
  assert.equal(box.ok, true);
  if (box.ok) assert.equal(box.value.authority, 'box');

  const unknown = registerFunnelRun(SCOPE_A, { run_id: 'run-auth-unknown', request_key: 'req-auth-unknown', authority: 'telepathy' });
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.equal(unknown.error, 'invalid_authority');
  assert.equal(countWhere('funnel_runs', 'request_key = ?', ['req-auth-unknown']), 0, 'an unknown authority writes nothing');
  const numeric = registerFunnelRun(SCOPE_A, { run_id: 'run-auth-numeric', request_key: 'req-auth-numeric', authority: 7 as unknown as string });
  assert.equal(numeric.ok, false);
  if (!numeric.ok) assert.equal(numeric.error, 'invalid_authority');

  // A run stored before the field existed still reads as 'box'. Three legacy
  // shapes are exercised in a rolled-back transaction each: no authority
  // column, a nullable NULL authority, and a stored unknown value.
  rolledBack(() => {
    createLegacyFunnelRuns(db, 'absent');
    insertLegacyRun(db, 'legacy-no-col', 'legacy-run-no-col', null, false);
    assert.ok(!columnsOf(db, 'funnel_runs').includes('authority'), 'precondition: column absent');
    assert.equal(readFunnelRun(SCOPE_A, 'legacy-no-col')?.authority, 'box', 'no column yet still reads box');
    MIG_193.up(db);
    assert.ok(columnsOf(db, 'funnel_runs').includes('authority'), 'migration adds the column');
    assert.equal(readFunnelRun(SCOPE_A, 'legacy-no-col')?.authority, 'box', 'after migration it still reads box');
    const row = queryOne<{ authority: string }>("SELECT authority FROM funnel_runs WHERE campaign_run_id = 'legacy-no-col'", []);
    assert.equal(row?.authority, 'box', 'existing rows get the box default');
  });

  rolledBack(() => {
    createLegacyFunnelRuns(db, 'nullable');
    insertLegacyRun(db, 'legacy-null', 'legacy-run-null', null, true);
    assert.equal(readFunnelRun(SCOPE_A, 'legacy-null')?.authority, 'box', 'a stored NULL reads as box');
    MIG_193.up(db);
    assert.equal(readFunnelRun(SCOPE_A, 'legacy-null')?.authority, 'box');
    const row = queryOne<{ authority: string }>("SELECT authority FROM funnel_runs WHERE campaign_run_id = 'legacy-null'", []);
    assert.equal(row?.authority, 'box', 'the migration backfills NULL to box');
  });

  rolledBack(() => {
    createLegacyFunnelRuns(db, 'nullable');
    insertLegacyRun(db, 'legacy-unknown', 'legacy-run-unknown', 'telepathy', true);
    assert.throws(
      () => readFunnelRun(SCOPE_A, 'legacy-unknown'),
      (err: unknown) => err instanceof FunnelRunsError && err.code === 'invalid_authority',
      'a stored unknown authority is refused on read',
    );
    MIG_193.up(db);
    assert.throws(
      () => readFunnelRun(SCOPE_A, 'legacy-unknown'),
      (err: unknown) => err instanceof FunnelRunsError && err.code === 'invalid_authority',
      'the migration never overwrites a non-empty authority value',
    );
  });

  // The rolled-back simulations left the live table intact.
  assert.equal(readFunnelRun(SCOPE_A, 'run-auth-cloud')?.authority, 'cloud');
});

// ---------------------------------------------------------------------------
// Routing read model: main address, pages, rules, default, versions, test
// ---------------------------------------------------------------------------

test('routing read model: main address, audience pages, rules, default, versions, active test, approval revision, no workspace row', () => {
  const runId = 'run-routing-1';
  const destination = {
    destination_id: 'dest-routing-1',
    revision: 3,
    run_id: runId,
    promise_id: 'promise-1',
    target: { kind: 'page', ref: 'https://example.test/main' },
    link_version: 2,
    source_precision: 'ad',
    approved_default: { target: { kind: 'page', ref: 'https://example.test/default' }, approval_id: 'approval-default-1' },
    approved_tags: ['solo', 'creators'],
    default_page_key: 'solo',
    pages: [
      {
        page_key: 'solo',
        address: 'https://example.test/solo',
        rules: { audience_tag: 'solo', hours: [9, 10], device: ['phone', 'desktop'] },
        state: 'published',
        versions: [
          { version: 'A', revision: 2, page_id: 'page-solo-a' },
          { version: 'B', revision: 1, page_id: 'page-solo-b' },
        ],
      },
      {
        page_key: 'creators',
        address: 'https://example.test/creators',
        rules: { campaign: ['launch'], days: ['mon', 'tue'] },
        state: 'draft',
        versions: [{ version: 'A', revision: 1, page_id: null }],
      },
    ],
  };
  const saved = saveDestination(SCOPE_A, destination);
  assert.equal(saved.ok, true);
  if (saved.ok) assert.equal(saved.replayed, false);
  const savedReplay = saveDestination(SCOPE_A, destination);
  assert.equal(savedReplay.ok, true);
  if (savedReplay.ok) assert.equal(savedReplay.replayed, true);
  const savedConflict = saveDestination(SCOPE_A, { ...destination, link_version: 3 });
  assert.equal(savedConflict.ok, false);
  if (!savedConflict.ok) assert.equal(savedConflict.error, 'conflict');

  // Two active tests (collecting, holding) plus one that moved to verified.
  assert.equal(
    saveExperiment(SCOPE_A, {
      experiment_id: 'exp-active', revision: 1, run_id: runId, state: 'collecting',
      route: { destination_id: 'dest-routing-1', page_key: 'solo' },
      baseline: { version: 'A', revision: 2 }, challenger: { version: 'B', revision: 1 },
      recovery_status: 'ready',
    }).ok,
    true,
  );
  assert.equal(
    saveExperiment(SCOPE_A, {
      experiment_id: 'exp-planned', revision: 1, run_id: runId, state: 'planned',
      route: { destination_id: 'dest-routing-1', page_key: 'creators' },
      baseline: { version: 'A', revision: 1 }, challenger: { version: 'B', revision: 1 },
    }).ok,
    true,
  );
  assert.equal(
    saveExperiment(SCOPE_A, {
      experiment_id: 'exp-finished', revision: 1, run_id: runId, state: 'collecting',
      route: { destination_id: 'dest-routing-1', page_key: 'solo' },
      baseline: { version: 'A', revision: 2 }, challenger: { version: 'B', revision: 1 },
    }).ok,
    true,
  );
  assert.equal(
    saveExperiment(SCOPE_A, {
      experiment_id: 'exp-finished', revision: 2, run_id: runId, state: 'verified',
      route: { destination_id: 'dest-routing-1', page_key: 'solo' },
      baseline: { version: 'A', revision: 2 }, challenger: { version: 'B', revision: 1 },
    }).ok,
    true,
  );
  const expReplay = saveExperiment(SCOPE_A, {
    experiment_id: 'exp-active', revision: 1, run_id: runId, state: 'collecting',
    route: { destination_id: 'dest-routing-1', page_key: 'solo' },
    baseline: { version: 'A', revision: 2 }, challenger: { version: 'B', revision: 1 },
    recovery_status: 'ready',
  });
  assert.equal(expReplay.ok, true);
  if (expReplay.ok) assert.equal(expReplay.replayed, true);
  const expConflict = saveExperiment(SCOPE_A, {
    experiment_id: 'exp-active', revision: 1, run_id: runId, state: 'verified',
    route: { destination_id: 'dest-routing-1', page_key: 'solo' },
    baseline: { version: 'A', revision: 2 }, challenger: { version: 'B', revision: 1 },
  });
  assert.equal(expConflict.ok, false);
  if (!expConflict.ok) assert.equal(expConflict.error, 'conflict');

  const routing = pageRouting(SCOPE_A, runId);
  assert.ok(routing);
  assert.equal(routing.destination_id, 'dest-routing-1');
  assert.equal(routing.main_address, 'https://example.test/main');
  assert.equal(routing.revision, 3, 'the destination revision an approval refers to');
  assert.equal(routing.approval_revision, 3);
  assert.equal(routing.promise_id, 'promise-1');
  assert.equal(routing.link_version, 2);
  assert.equal(routing.source_precision, 'ad');
  assert.equal(routing.default_page_key, 'solo');
  assert.deepEqual(routing.approved_tags, ['solo', 'creators']);
  assert.deepEqual(routing.approved_default, {
    target: { kind: 'page', ref: 'https://example.test/default' },
    approval_id: 'approval-default-1',
  });

  assert.deepEqual(routing.pages.map((p) => p.page_key), ['creators', 'solo']);
  const solo = routing.pages.find((p) => p.page_key === 'solo')!;
  assert.equal(solo.is_default, true);
  assert.equal(solo.address, 'https://example.test/solo');
  assert.equal(solo.state, 'published');
  assert.deepEqual(solo.rules, { audience_tag: 'solo', hours: [9, 10], device: ['phone', 'desktop'] });
  assert.deepEqual(solo.versions, [
    { version: 'A', revision: 2, page_id: 'page-solo-a' },
    { version: 'B', revision: 1, page_id: 'page-solo-b' },
  ]);
  const creators = routing.pages.find((p) => p.page_key === 'creators')!;
  assert.equal(creators.is_default, false);
  assert.equal(creators.address, 'https://example.test/creators');
  assert.equal(creators.state, 'draft');
  assert.deepEqual(creators.rules, { campaign: ['launch'], days: ['mon', 'tue'] });

  assert.ok((FUNNEL_ACTIVE_TEST_STATES as readonly string[]).includes('collecting'));
  assert.equal(routing.active_tests.length, 1, 'the planned and the verified tests are not active');
  const active = routing.active_tests[0];
  assert.equal(active.experiment_id, 'exp-active');
  assert.equal(active.state, 'collecting');
  assert.equal(active.revision, 1);
  assert.deepEqual(active.scope, { destination_id: 'dest-routing-1', page_key: 'solo' });
  assert.deepEqual(active.baseline, { version: 'A', revision: 2 });
  assert.deepEqual(active.challenger, { version: 'B', revision: 1 });
  assert.deepEqual(routing.active_test, active);

  assert.equal(pageRouting(SCOPE_B, runId), null, 'another company reads nothing');
  assert.equal(pageRouting(SCOPE_A2, runId), null, 'another location reads nothing');
  assert.equal(pageRouting(SCOPE_A, runId, 'dest-other'), null);

  // The read model never depends on a seeded workspace row: with every
  // workspace row deleted (inside a rolled-back transaction) it still answers.
  db.pragma('foreign_keys = OFF');
  try {
    rolledBack(() => {
      db.exec('DELETE FROM workspaces');
      assert.equal(queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM workspaces', [])?.n ?? -1, 0);
      const withoutWorkspaces = pageRouting(SCOPE_A, runId);
      assert.ok(withoutWorkspaces);
      assert.equal(withoutWorkspaces.main_address, 'https://example.test/main');
      const registered = registerFunnelRun(SCOPE_A, { run_id: 'run-no-workspace', request_key: 'req-no-workspace' });
      assert.equal(registered.ok, true);
    });
  } finally {
    db.pragma('foreign_keys = ON');
  }
});

// ---------------------------------------------------------------------------
// Decisions, approvals, alerts and report receipts
// ---------------------------------------------------------------------------

test('projections: decisions, approvals, incidents and report receipts hold their contracts', () => {
  const runId = 'run-proj-1';

  // Decision: written once per decision_id.
  const decision = {
    decision_id: 'decision-1', run_id: runId, experiment_id: 'exp-1', page_key: 'solo', idea: 'B2',
    verdict: 'recommend_b', number_verdict: { a: { visitors: 200, outcomes: 10, rate: 0.05 }, b: { visitors: 200, outcomes: 18, rate: 0.09 }, difference_points: 4, z: 1.9, interval_points: [0.1, 7.9], winner: 'B', quality_ok: true },
    reason: 'Version B lifted sign-ups.', cutoff: '2026-12-21T05:00:00Z', decided_at: '2026-12-22T06:00:00Z',
    evidence: 'runs/run-proj-1/decision-1.json',
  };
  const dec = recordDecision(SCOPE_A, decision);
  assert.equal(dec.ok, true);
  if (dec.ok) assert.equal(dec.replayed, false);
  assert.deepEqual(getFunnelDecision(SCOPE_A, 'decision-1'), decision);
  assert.equal(listFunnelDecisions(SCOPE_A, runId).length, 1);
  const decReplay = recordDecision(SCOPE_A, decision);
  assert.equal(decReplay.ok, true);
  if (decReplay.ok) assert.equal(decReplay.replayed, true);
  const decConflict = recordDecision(SCOPE_A, { ...decision, verdict: 'keep_a' });
  assert.equal(decConflict.ok, false);
  if (!decConflict.ok) assert.equal(decConflict.error, 'conflict');
  const decBadIdea = recordDecision(SCOPE_A, { ...decision, decision_id: 'decision-bad', idea: 'X9' });
  assert.equal(decBadIdea.ok, false);
  const decBadVerdict = recordDecision(SCOPE_A, { ...decision, decision_id: 'decision-bad2', verdict: 'winner' });
  assert.equal(decBadVerdict.ok, false);
  if (!decBadVerdict.ok) assert.equal(decBadVerdict.error, 'invalid_state');
  assert.equal(getFunnelDecision(SCOPE_B, 'decision-1'), null);

  // Approval projection: pending -> approved advances the revision.
  const pending = {
    approval_id: 'approval-proj-1', client_id: 'company-a', location_id: 'location-a', run_id: runId,
    request: {
      kind: 'traffic_routing', action: 'split.start', object: { kind: 'destination', id: 'dest-routing-1', revision: 3 },
      plan: 'Send half the solo page visitors to version B.', audience: 'Solo audience', amount: null,
      expires_at: '2026-12-29T00:00:00Z', undo: 'Switch the route back to A only.',
    },
    status: 'pending', decided_by: null, decided_at: null, decided_in: null,
  };
  const appr = recordFunnelApproval(SCOPE_A, pending);
  assert.equal(appr.ok, true);
  if (appr.ok) assert.equal(appr.replayed, false);
  const apprReplay = recordFunnelApproval(SCOPE_A, pending);
  assert.equal(apprReplay.ok, true);
  if (apprReplay.ok) assert.equal(apprReplay.replayed, true);
  const approved = {
    ...pending, status: 'approved', decided_by: { kind: 'owner', id: 'owner-1' },
    decided_at: '2026-12-22T15:00:00Z', decided_in: 'command_center',
  };
  const apprApproved = recordFunnelApproval(SCOPE_A, approved);
  assert.equal(apprApproved.ok, true);
  if (apprApproved.ok) assert.equal(apprApproved.replayed, false);
  const apprRow = queryOne<{ revision: number; status: string }>(
    "SELECT revision, status FROM funnel_approvals WHERE company_id = ? AND approval_id = 'approval-proj-1'",
    [SCOPE_A.companyId],
  )!;
  assert.equal(apprRow.status, 'approved');
  assert.equal(apprRow.revision, 2);
  assert.deepEqual(getFunnelApproval(SCOPE_A, 'approval-proj-1'), approved);
  // A late replay of the pending request cannot move the decided approval back.
  const latePending = recordFunnelApproval(SCOPE_A, pending);
  assert.equal(latePending.ok, true);
  if (latePending.ok) assert.equal(latePending.replayed, true);
  assert.deepEqual(getFunnelApproval(SCOPE_A, 'approval-proj-1'), approved);
  assert.equal(
    queryOne<{ revision: number }>("SELECT revision FROM funnel_approvals WHERE approval_id = 'approval-proj-1'", [])?.revision,
    2,
  );
  assert.equal(listRunApprovals(SCOPE_A, runId).length, 1);
  assert.equal(countWhere('funnel_approvals', 'approval_id = ?', ['approval-proj-1']), 1);
  const apprWrongScope = recordFunnelApproval(SCOPE_A2, pending);
  assert.equal(apprWrongScope.ok, false);
  const apprBadKind = recordFunnelApproval(SCOPE_A, { ...pending, approval_id: 'approval-bad', request: { ...pending.request, kind: 'mystery_kind' } });
  assert.equal(apprBadKind.ok, false);

  // Incidents: fixed alert kinds, state, repeat_key stops repeats, first/last seen.
  assert.deepEqual([...FUNNEL_ALERT_KINDS], ['page_error_spike', 'tracking_stopped', 'slow_page', 'ad_account_disconnected', 'integration_disconnected']);
  const alert = recordAlert(SCOPE_A, {
    alert_kind: 'slow_page', run_id: runId, state: 'open', repeat_key: 'slow:solo',
    first_seen_at: '2026-12-22T10:00:00Z', last_seen_at: '2026-12-22T10:00:00Z',
    line: 'The solo page is slow to load.', page_key: 'solo',
  });
  assert.equal(alert.ok, true);
  if (alert.ok) assert.equal(alert.replayed, false);
  const repeated = recordAlert(SCOPE_A, {
    alert_kind: 'slow_page', run_id: runId, state: 'acknowledged', repeat_key: 'slow:solo',
    first_seen_at: '2026-12-22T09:55:00Z', last_seen_at: '2026-12-22T10:15:00Z',
    line: 'The solo page is still slow to load.', page_key: 'solo',
  });
  assert.equal(repeated.ok, true);
  if (repeated.ok) {
    assert.equal(repeated.replayed, false);
    assert.equal(repeated.value.first_seen_at, '2026-12-22T09:55:00Z', 'first seen is the earliest seen');
    assert.equal(repeated.value.last_seen_at, '2026-12-22T10:15:00Z');
    assert.equal(repeated.value.state, 'acknowledged');
  }
  assert.equal(countWhere('funnel_incidents', 'repeat_key = ?', ['slow:solo']), 1, 'a repeat makes no second incident row');
  const recovered = recordAlert(SCOPE_A, {
    alert_kind: 'tracking_stopped', run_id: runId, state: 'open', repeat_key: 'tracking:solo',
    first_seen_at: '2026-12-22T11:00:00Z', last_seen_at: '2026-12-22T11:00:00Z', line: 'Tracking stopped.', page_key: 'solo',
  });
  assert.equal(recovered.ok, true);
  assert.equal(
    recordAlert(SCOPE_A, {
      alert_kind: 'tracking_stopped', run_id: runId, state: 'recovered', repeat_key: 'tracking:solo',
      first_seen_at: '2026-12-22T11:00:00Z', last_seen_at: '2026-12-22T11:30:00Z', line: 'Tracking recovered.', page_key: 'solo',
    }).ok,
    true,
  );
  const badKind = recordAlert(SCOPE_A, {
    alert_kind: 'fire_alarm', run_id: runId, state: 'open', repeat_key: 'bad:1',
    first_seen_at: '2026-12-22T11:00:00Z', last_seen_at: '2026-12-22T11:00:00Z', line: 'Unknown kind.',
  });
  assert.equal(badKind.ok, false);
  if (!badKind.ok) assert.equal(badKind.error, 'invalid_alert_kind');
  const badState = recordAlert(SCOPE_A, {
    alert_kind: 'slow_page', run_id: runId, state: 'resolved', repeat_key: 'bad:2',
    first_seen_at: '2026-12-22T11:00:00Z', last_seen_at: '2026-12-22T11:00:00Z', line: 'Unknown state.',
  });
  assert.equal(badState.ok, false);
  if (!badState.ok) assert.equal(badState.error, 'invalid_state');
  const kindConflict = recordAlert(SCOPE_A, {
    alert_kind: 'page_error_spike', run_id: runId, state: 'open', repeat_key: 'slow:solo',
    first_seen_at: '2026-12-22T10:20:00Z', last_seen_at: '2026-12-22T10:20:00Z', line: 'Different incident, same key.',
  });
  assert.equal(kindConflict.ok, false);
  if (!kindConflict.ok) assert.equal(kindConflict.error, 'conflict');
  const open = openAlerts(SCOPE_A, runId);
  assert.equal(open.length, 1, 'the recovered alert is not open');
  assert.equal(open[0].repeat_key, 'slow:solo');
  assert.equal(open[0].state, 'acknowledged');
  assert.deepEqual(openAlerts(SCOPE_B, runId), []);

  // Report receipts: one row per report revision, one per delivery_key.
  const receipt = {
    report_id: 'report-1', revision: 1, run_id: runId,
    period: { start: '2026-12-14T05:00:00Z', end: '2026-12-21T05:00:00Z' },
    cutoff: '2026-12-21T05:00:00Z', timezone: 'America/New_York', channel: 'email',
    recipient_ref: 'owner-1', delivery_key: 'deliver-report-1', provider_status: 'not_sent',
    text_file: 'runs/run-proj-1/report.txt', corrects_report_id: null,
  };
  const rec = recordReportReceipt(SCOPE_A, receipt);
  assert.equal(rec.ok, true);
  if (rec.ok) assert.equal(rec.replayed, false);
  const recReplay = recordReportReceipt(SCOPE_A, receipt);
  assert.equal(recReplay.ok, true);
  if (recReplay.ok) assert.equal(recReplay.replayed, true);
  const recSent = recordReportReceipt(SCOPE_A, { ...receipt, provider_status: 'delivered' });
  assert.equal(recSent.ok, true);
  if (recSent.ok) {
    assert.equal(recSent.replayed, false);
    assert.equal(recSent.value.provider_status, 'delivered');
  }
  assert.equal(countWhere('funnel_report_receipts', 'report_id = ?', ['report-1']), 1);
  assert.equal(
    (queryOne<{ provider_status: string }>("SELECT provider_status FROM funnel_report_receipts WHERE report_id = 'report-1'", [])?.provider_status),
    'delivered',
  );
  // A late replay of the earlier delivery state cannot move it backwards.
  const lateNotSent = recordReportReceipt(SCOPE_A, receipt);
  assert.equal(lateNotSent.ok, true);
  if (lateNotSent.ok) {
    assert.equal(lateNotSent.replayed, true);
    assert.equal(lateNotSent.value.provider_status, 'delivered');
  }
  assert.equal(
    queryOne<{ provider_status: string }>("SELECT provider_status FROM funnel_report_receipts WHERE report_id = 'report-1'", [])?.provider_status,
    'delivered',
  );
  const recConflict = recordReportReceipt(SCOPE_A, { ...receipt, provider_status: 'delivered', text_file: 'runs/run-proj-1/other.txt' });
  assert.equal(recConflict.ok, false);
  if (!recConflict.ok) assert.equal(recConflict.error, 'conflict');
  const recSameKey = recordReportReceipt(SCOPE_A, { ...receipt, report_id: 'report-2', provider_status: 'not_sent' });
  assert.equal(recSameKey.ok, false);
  if (!recSameKey.ok) assert.equal(recSameKey.error, 'conflict');
  const recBadChannel = recordReportReceipt(SCOPE_A, { ...receipt, report_id: 'report-3', delivery_key: 'deliver-3', channel: 'carrier_pigeon' });
  assert.equal(recBadChannel.ok, false);
  assert.equal(listReportReceipts(SCOPE_A, runId).length, 1);
  assert.deepEqual(listReportReceipts(SCOPE_B, runId), []);
});

// ---------------------------------------------------------------------------
// funnel_events retention (F51: the new event table is pruned)
// ---------------------------------------------------------------------------

test('funnel_events is aged out by db-retention while the established result shape stays', async () => {
  run('DELETE FROM funnel_events');
  const daysAgo = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  const insertEvent = (eventId: string, createdAt: string) =>
    run(
      `INSERT INTO funnel_events (company_id, location_id, event_id, run_id, event_type, occurred_at, created_at, payload_sha256, payload_json)
       VALUES ('company-a', 'location-a', ?, 'run-retention-1', 'check_in', ?, ?, 'h', '{}')`,
      [eventId, createdAt, createdAt],
    );

  insertEvent('retention-old', daysAgo(200)); // > 90-day default
  insertEvent('retention-fresh', daysAgo(1));

  const result = await runDbRetention();
  assert.equal(result.skippedReason, undefined);
  assert.equal(result.deletedFunnelEvents, 1, 'the 200-day event is pruned, the fresh one survives');
  assert.deepEqual(
    Object.keys(result.deleted).sort(),
    ['events', 'presentation_stage_timings', 'sse_event_log', 'system_status_snapshots', 'task_activities'],
    'the established five-key shape of result.deleted is unchanged',
  );
  assert.equal(countWhere('funnel_events', 'event_id = ?', ['retention-old']), 0);
  assert.equal(countWhere('funnel_events', 'event_id = ?', ['retention-fresh']), 1);
  assert.match(
    queryOne<{ message: string }>(
      `SELECT message FROM events WHERE type = 'db_retention_ran' AND task_id IS NULL ORDER BY created_at DESC, rowid DESC LIMIT 1`,
      [],
    )?.message ?? '',
    /funnel_events=1/,
  );

  // The env override is respected; a garbage value falls back to the 90-day default.
  insertEvent('retention-ten-days', daysAgo(10));
  process.env.FUNNEL_EVENTS_RETENTION_DAYS = '5';
  let override;
  try {
    override = await runDbRetention();
  } finally {
    delete process.env.FUNNEL_EVENTS_RETENTION_DAYS;
  }
  assert.equal(override.deletedFunnelEvents, 1);
  assert.equal(countWhere('funnel_events', 'event_id = ?', ['retention-ten-days']), 0);

  insertEvent('retention-ten-days-2', daysAgo(10));
  process.env.FUNNEL_EVENTS_RETENTION_DAYS = 'not-a-number';
  try {
    await runDbRetention();
  } finally {
    delete process.env.FUNNEL_EVENTS_RETENTION_DAYS;
  }
  assert.equal(countWhere('funnel_events', 'event_id = ?', ['retention-ten-days-2']), 1, 'a garbage override falls back to 90 days');
});
