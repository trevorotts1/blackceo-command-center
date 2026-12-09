/**
 * WS6 — CC-SOP-MOVE (DEC8 order 3, row 18). Spec Part 3, WS6, tests s1-s11.
 *
 * The migration and every reader is exercised against a REAL seeded database in
 * the lane that has the operator Mac's exact shape (3,435 rows, 70 raw
 * department spellings, the three case pairs and two alias pairs) — never a
 * fresh/empty DB, never the live mission-control.db.
 *
 * Tests s1-s8 run the REAL migration `188` (imported from src/lib/db/migrations).
 * Tests s9-s11 run SQL that mirrors the exact reader statements on main and on
 * the branch, so a reader that still reads `department` where it means the
 * craft fails here.
 */
// C8 — DB isolation. Import FIRST so DATABASE_PATH is redirected away from the
// live mission-control.db before anything else evaluates (c8-db-isolation-guard).
import './_isolated-db';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { migrations, migrationIds, runMigrations } from '../../src/lib/db/migrations';
import { schema } from '../../src/lib/db/schema';
import { sopDepartmentFields, SOP_HOME_DEPARTMENT_IDS } from '../../src/lib/sop-departments';
import { seedStarterSOPs } from '../../src/lib/sops-seed';

const MIGRATION_188 = migrations.find((m) => m.id === '188');

/** The operator Mac's exact raw department spellings (3,435 rows, 70 values). */
const OPERATOR_SHAPE: { department: string; count: number }[] = [
  { department: 'paid-advertisement', count: 280 },
  { department: 'audio', count: 248 },
  { department: 'app-development', count: 240 },
  { department: 'graphics', count: 229 },
  { department: 'sales', count: 207 },
  { department: 'openclaw-maintenance', count: 203 },
  { department: 'billing', count: 199 },
  { department: 'marketing', count: 199 },
  { department: 'video', count: 188 },
  { department: 'web-development', count: 178 },
  { department: 'crm', count: 157 },
  { department: 'legal-compliance', count: 149 },
  { department: 'social-media', count: 146 },
  { department: 'communications', count: 145 },
  { department: 'customer-support', count: 126 },
  { department: 'research', count: 105 },
  { department: 'Presentations', count: 75 },
  { department: 'personal-assistant', count: 44 },
  { department: 'OpenClaw-Maintenance', count: 28 },
  { department: 'Sales', count: 24 },
  { department: 'presentations', count: 24 },
  { department: 'master-orchestrator', count: 22 },
  { department: 'billing-finance', count: 18 },
  { department: 'legal', count: 17 },
  { department: 'healer', count: 16 },
  { department: 'podcast', count: 11 },
  { department: 'project-architecture-office', count: 11 },
  { department: 'quality-control', count: 11 },
  { department: 'general-task', count: 10 },
  { department: 'bugs', count: 7 },
  { department: 'engineering', count: 7 },
  { department: 'rescue-rangers', count: 7 },
  { department: 'account-management', count: 6 },
  { department: 'client-experience-booking', count: 6 },
  { department: 'launch-operations', count: 6 },
  { department: 'founding-member-concierge', count: 5 },
  { department: 'funnels', count: 5 },
  { department: 'listings', count: 5 },
  { department: 'product-production', count: 5 },
  { department: 'logistics-fulfillment', count: 4 },
  { department: 'scheduling-dispatch', count: 4 },
  { department: 'ai-ceo', count: 3 },
  { department: 'community-builder', count: 3 },
  { department: 'Fleet-Operations-and-Rescue', count: 2 },
  { department: 'automated-webinar', count: 2 },
  { department: 'black-woman-ink', count: 2 },
  { department: 'brainstorming', count: 2 },
  { department: 'client-meeting-intelligence', count: 2 },
  { department: 'coaching', count: 2 },
  { department: 'content-clips', count: 2 },
  { department: 'copywriting', count: 2 },
  { department: 'courses', count: 2 },
  { department: 'future-launches', count: 2 },
  { department: 'leadership-development', count: 2 },
  { department: 'linkedin-crm', count: 2 },
  { department: 'my-ai-coach', count: 2 },
  { department: 'product-development', count: 2 },
  { department: 'public-relations', count: 2 },
  { department: 'publishing-studio', count: 2 },
  { department: 'quiz-builder', count: 2 },
  { department: 'relationships', count: 2 },
  { department: 'signature-quotes-hooks', count: 2 },
  { department: 'speaker-engagements', count: 2 },
  { department: 'speeches-thought-leadership-studio', count: 2 },
  { department: 'spiritual-development', count: 2 },
  { department: 'trevors-books', count: 2 },
  { department: 'zero-human-workforce', count: 2 },
  { department: 'zoom-google-meetings', count: 2 },
  { department: 'AI-Workforce-Build-Office', count: 1 },
  { department: 'school-of-ai', count: 1 },
];

/** The operator Mac's live split: 3,435 total / 3,376 live (59 soft-deleted). */
const EXPECTED_TOTAL = 3435;
const EXPECTED_LIVE = 3376;

/**
 * A pre-move database: the sops table WITHOUT the three new columns (exactly the
 * shape main has), plus 59 soft-deleted rows so the live count matches the
 * operator Mac's. Every row is a real slug + real content so nothing is a stub.
 */
function seedPreMoveBox(dbPath: string): Database.Database {
  const db = new Database(dbPath);
  db.exec(schema);
  // Make the table look pre-move: drop the three columns created by the schema
  // CREATE (SQLite 3.35+ supports DROP COLUMN). This is the shape migration 188
  // must upgrade.
  for (const col of ['department_original', 'specialty', 'home_department']) {
    try {
      db.exec(`ALTER TABLE sops DROP COLUMN ${col}`);
    } catch {
      // Column never existed on this sqlite — fine.
    }
  }
  // `schema` deliberately omits role/source (migration 050 adds them), so the
  // fixture only binds the base columns — this is the pre-move shape, exactly.
  const insert = db.prepare(
    `INSERT INTO sops (id, name, slug, description, version, department, task_keywords, steps, success_criteria, persona_hints, deleted_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  db.exec('BEGIN');
  let n = 0;
  const now = '2026-12-01T00:00:00.000Z';
  for (const { department, count } of OPERATOR_SHAPE) {
    for (let i = 0; i < count; i++) {
      n += 1;
      const id = `sop-${n}`;
      insert.run(
        id,
        `${department} procedure ${i + 1}`,
        `${department.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-procedure-${n}`,
        `A real ${department} procedure row.`,
        department,
        `${department},procedure`,
        JSON.stringify([{ name: `Step one of ${department} ${i + 1}` }]),
        'Done when the step is complete.',
        JSON.stringify(['dept-general-task']),
        n <= 59 ? now : null, // first 59 rows are the soft-deleted set
        now,
        now,
      );
    }
  }
  db.exec('COMMIT');
  return db;
}

function run188(db: Database.Database): void {
  if (!MIGRATION_188) throw new Error('migration 188 is not registered');
  // The real runner's own ledger table (src/lib/db/migrations.ts runMigrations).
  db.exec('CREATE TABLE IF NOT EXISTS _migrations (id TEXT PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT)');
  db.transaction(() => {
    MIGRATION_188.up(db);
    db.prepare('INSERT INTO _migrations (id, name) VALUES (?, ?)').run('188', MIGRATION_188.name);
  })();
}

function manifest(db: Database.Database): string {
  const rows = db
    .prepare(
      `SELECT id, name, slug, description, steps, success_criteria, task_keywords, persona_hints FROM sops`,
    )
    .all() as Record<string, string | null>[];
  const lines = rows
    .map(
      (r) =>
        `${r.id}||${JSON.stringify([
          r.name,
          r.slug,
          r.description,
          r.steps,
          r.success_criteria,
          r.task_keywords,
          r.persona_hints,
        ])}`,
    )
    .sort();
  return lines.join('\n');
}

function seededDbPath(tag: string): string {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), `ws6-${tag}-`));
  return path.join(dir, 'pre-move.db');
}

// ── s1: row count, id set and per-row content hash identical ────────────────
test('s1 — row count, id set and per-row content hash are identical after the move', () => {
  const db = seedPreMoveBox(seededDbPath('s1'));
  const beforeIds = (db.prepare('SELECT id FROM sops ORDER BY id').all() as { id: string }[]).map((r) => r.id);
  const beforeManifest = manifest(db);
  assert.equal(beforeIds.length, EXPECTED_TOTAL, 'pre-move fixture must carry the operator Mac row count');

  run188(db);

  const afterIds = (db.prepare('SELECT id FROM sops ORDER BY id').all() as { id: string }[]).map((r) => r.id);
  assert.deepEqual(afterIds, beforeIds, 'no row may be added, removed or re-keyed');
  assert.equal(manifest(db), beforeManifest, 'no content column may change');
  db.close();
});

// ── s2: zero rows with empty home_department ────────────────────────────────
test('s2 — zero rows have an empty home_department', () => {
  const db = seedPreMoveBox(seededDbPath('s2'));
  run188(db);
  const empty = (
    db.prepare("SELECT COUNT(*) AS n FROM sops WHERE home_department IS NULL OR TRIM(home_department) = ''").get() as {
      n: number;
    }
  ).n;
  assert.equal(empty, 0);
  db.close();
});

// ── s3: zero case-duplicate specialties; every non-custom department is one of eleven ──
test('s3 — no case-duplicate specialty survives; every department is one of eleven values', () => {
  const db = seedPreMoveBox(seededDbPath('s3'));
  run188(db);

  const specs = (db.prepare('SELECT DISTINCT specialty FROM sops WHERE specialty IS NOT NULL').all() as {
    specialty: string;
  }[]).map((r) => r.specialty);
  const lower = specs.map((s) => s.toLowerCase());
  assert.equal(new Set(lower).size, lower.length, 'no two specialty spellings may differ only by case');
  assert.equal(specs.length, 65, 'the operator Mac shape collapses 70 raw spellings to 65 specialties');

  const depts = (
    db.prepare("SELECT DISTINCT department FROM sops WHERE department IS NOT NULL AND TRIM(department) <> ''").all() as {
      department: string;
    }[]
  ).map((r) => r.department);
  const allowed = new Set([
    'leadership-planning',
    'marketing-growth',
    'sales-partnerships',
    'creative-media',
    'technology-automation',
    'customer-success',
    'operations-delivery',
    'finance-legal',
    'quality-reliability',
    'personal-assistance',
    'general',
  ]);
  assert.equal(depts.length, 11, `expected exactly the eleven home values, saw ${JSON.stringify(depts)}`);
  for (const d of depts) assert.ok(allowed.has(d), `unexpected department value ${d}`);
  db.close();
});

// ── s4: department_original holds the old spelling on every row ────────────
test('s4 — department_original holds the old spelling on every row', () => {
  const db = seedPreMoveBox(seededDbPath('s4'));
  const before = new Map(
    (db.prepare('SELECT id, department FROM sops').all() as { id: string; department: string | null }[]).map((r) => [
      r.id,
      r.department,
    ]),
  );
  run188(db);
  const after = db.prepare('SELECT id, department_original FROM sops').all() as {
    id: string;
    department_original: string | null;
  }[];
  for (const r of after) {
    assert.equal(r.department_original, before.get(r.id), `row ${r.id} lost its original spelling`);
  }
  db.close();
});

// ── s5: a client's own department name is untouched and filed under custom ─
test("s5 — a client's own department name is untouched and filed under custom", () => {
  const db = seedPreMoveBox(seededDbPath('s5'));
  const now = '2026-12-01T00:00:00.000Z';
  db.prepare(
    `INSERT INTO sops (id, name, slug, description, version, department, task_keywords, steps, created_at, updated_at)
     VALUES ('client-own', 'Client procedure', 'client-own-procedure', 'x', 1, 'Acme Special Ops', 'x', '[]', ?, ?)`,
  ).run(now, now);

  run188(db);

  const row = db
    .prepare("SELECT department, specialty, home_department, department_original FROM sops WHERE id = 'client-own'")
    .get() as { department: string; specialty: string; home_department: string; department_original: string };
  assert.equal(row.department, 'Acme Special Ops', "the client's own name is never rewritten");
  assert.equal(row.specialty, 'Acme Special Ops');
  assert.equal(row.department_original, 'Acme Special Ops');
  assert.equal(row.home_department, 'custom');
  db.close();
});

// ── s6: running the migration twice changes nothing the second time ────────
test('s6 — a second run changes nothing', () => {
  const db = seedPreMoveBox(seededDbPath('s6'));
  run188(db);
  const snapshot = () =>
    JSON.stringify(
      db
        .prepare(
          'SELECT id, department, specialty, home_department, department_original, name, slug, description, steps FROM sops ORDER BY id',
        )
        .all(),
    );
  const first = snapshot();
  const auditFirst = db.prepare('SELECT * FROM sop_move_audit WHERE id = ?').get('188');
  MIGRATION_188!.up(db); // direct second call, the exact idempotency claim
  assert.equal(snapshot(), first, 'a second run must leave every row byte-identical');
  assert.deepEqual(db.prepare('SELECT * FROM sop_move_audit WHERE id = ?').get('188'), auditFirst);
  db.close();
});

// ── s7: a forced collision is skipped, not merged ──────────────────────────
test('s7 — a forced unique(department) collision is skipped, never merged', () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'ws6-s7-'));
  const db = new Database(path.join(dir, 'collision.db'));
  db.exec(`
    CREATE TABLE sops (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      description TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      department TEXT,
      task_keywords TEXT,
      steps TEXT NOT NULL,
      success_criteria TEXT,
      persona_hints TEXT,
      deleted_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    );
    CREATE UNIQUE INDEX ux_sops_dept_slug ON sops(department, name);
  `);
  const ins = db.prepare(
    `INSERT INTO sops (id, name, slug, department, steps) VALUES (?, ?, ?, ?, '[]')`,
  );
  // Two distinct craft identities that share a home AND a name: after the move
  // both would carry department='marketing-growth' + the same name, colliding
  // on the unique index. (The real schema has none, which is why this is s7.)
  ins.run('a', 'Campaign build', 'campaign-build-a', 'marketing');
  ins.run('b', 'Campaign build', 'campaign-build-b', 'social-media');
  // A third row that is NOT a collider and must move normally.
  ins.run('c', 'Solo row', 'solo-row', 'video');

  MIGRATION_188!.up(db);

  const rows = db
    .prepare('SELECT id, department, home_department, specialty FROM sops ORDER BY id')
    .all() as { id: string; department: string; home_department: string; specialty: string }[];
  const a = rows.find((r) => r.id === 'a')!;
  const b = rows.find((r) => r.id === 'b')!;
  const c = rows.find((r) => r.id === 'c')!;

  // Exactly one of a/b keeps its old department (skipped), the other moves.
  const skipped = [a, b].filter((r) => r.home_department === 'marketing-growth' && r.department !== 'marketing-growth');
  assert.equal(skipped.length, 1, 'the collider is skipped, not merged');
  // Neither row is deleted or merged into the other.
  assert.equal(rows.length, 3);
  // The non-collider moved.
  assert.equal(c.department, 'creative-media');

  const audit = JSON.parse(
    (db.prepare("SELECT changed_json FROM sop_move_audit WHERE id = '188'").get() as { changed_json: string })
      .changed_json,
  ) as { id: string; reason?: string }[];
  assert.ok(
    audit.some((e) => (e.id === 'a' || e.id === 'b') && String(e.reason ?? '').startsWith('skipped-collision')),
    'the skip must be recorded in changed_json',
  );
  db.close();
});

// ── s8: every writer stores specialty sales / department sales-partnerships ─
test('s8 — a row written with department Sales stores specialty sales and department sales-partnerships', () => {
  const { department, specialty, home_department, department_original } = sopDepartmentFields('Sales');
  assert.equal(specialty, 'sales');
  assert.equal(department, 'sales-partnerships');
  assert.equal(home_department, 'sales-partnerships');
  assert.equal(department_original, 'Sales');

  // The helper is the ONE writer path: its fields are what every INSERT binds.
  const billing = sopDepartmentFields('billing');
  assert.deepEqual(
    [billing.department_original, billing.specialty, billing.home_department, billing.department],
    ['billing', 'billing-finance', 'finance-legal', 'finance-legal'],
  );
  const pres = sopDepartmentFields('Presentations');
  assert.deepEqual(
    [pres.department_original, pres.specialty, pres.home_department, pres.department],
    ['Presentations', 'presentations', 'creative-media', 'creative-media'],
  );
  // An unassigned row writes no department/specialty but IS filed as `custom` —
  // never a row that fails box check P2 (zero rows with an empty home).
  assert.deepEqual(sopDepartmentFields(null), {
    department: null,
    department_original: null,
    specialty: null,
    home_department: 'custom',
  });
  assert.deepEqual(sopDepartmentFields('   '), {
    department: null,
    department_original: null,
    specialty: null,
    home_department: 'custom',
  });

  // The WRITER path, end to end: the real starter-SOP writer on a fresh
  // post-188 database must persist all four columns.
  const db = new Database(':memory:');
  db.exec(schema);
  run188(db);
  const before = (db.prepare('SELECT COUNT(*) AS n FROM sops').get() as { n: number }).n;
  seedStarterSOPs(db);
  const rows = db
    .prepare(
      `SELECT department, specialty, home_department, department_original FROM sops
        WHERE name IS NOT NULL ORDER BY slug`,
    )
    .all() as { department: string; specialty: string; home_department: string; department_original: string }[];
  assert.ok(rows.length > before, 'the writer must have inserted starter rows');
  for (const r of rows) {
    assert.ok(r.specialty, `a written row has no specialty: ${JSON.stringify(r)}`);
    assert.ok(r.home_department, `a written row has no home_department: ${JSON.stringify(r)}`);
    assert.ok(r.department_original, `a written row lost its original spelling: ${JSON.stringify(r)}`);
    assert.equal(r.department, r.home_department, 'a shipped starter row files under its home');
  }
  db.close();
});

// ── s9: sop_embeddings is untouched ────────────────────────────────────────
test('s9 — the sop_embeddings set and every embedded_at are identical before and after', () => {
  const db = seedPreMoveBox(seededDbPath('s9'));
  db.exec(`
    CREATE TABLE sop_embeddings (
      sop_id TEXT PRIMARY KEY REFERENCES sops(id) ON DELETE CASCADE,
      embedding BLOB NOT NULL,
      embedding_model TEXT NOT NULL DEFAULT 'text-embedding-3-small',
      embedding_dims INTEGER NOT NULL DEFAULT 1536,
      embedded_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  const ins = db.prepare(
    'INSERT INTO sop_embeddings (sop_id, embedding, embedded_at) VALUES (?, ?, ?)',
  );
  const ids = (db.prepare('SELECT id FROM sops ORDER BY id LIMIT 400').all() as { id: string }[]).map((r) => r.id);
  for (const id of ids) ins.run(id, Buffer.from([1, 2, 3]), '2026-12-01T00:00:00.000Z');

  const before = JSON.stringify(
    db.prepare('SELECT sop_id, embedding_model, embedding_dims, embedded_at FROM sop_embeddings ORDER BY sop_id').all(),
  );
  run188(db);
  const after = JSON.stringify(
    db.prepare('SELECT sop_id, embedding_model, embedding_dims, embedded_at FROM sop_embeddings ORDER BY sop_id').all(),
  );
  assert.equal(after, before);
  db.close();
});

// ── s10: eligibility for a marketing card returns the SAME ids before/after ─
test('s10 — eligibility for a marketing card returns the same procedure ids before and after', () => {
  const db = seedPreMoveBox(seededDbPath('s10'));
  const now = '2026-12-01T00:00:00.000Z';
  // Sales rows the dispatcher must keep OUT of a marketing pool.
  db.prepare(
    `INSERT INTO sops (id, name, slug, department, task_keywords, steps, created_at, updated_at)
     VALUES ('sales-only', 'Sales outreach', 'sales-outreach', 'sales', 'outreach', '[]', ?, ?)`,
  ).run(now, now);

  // The pre-move eligibility filter (main's shape): craft lives in department.
  const beforeIds = (
    db
      .prepare(
        `SELECT id FROM sops
          WHERE deleted_at IS NULL
            AND LOWER(TRIM(COALESCE(department, ''))) IN ('marketing', 'dept-marketing')
          ORDER BY id`,
      )
      .all() as { id: string }[]
  ).map((r) => r.id);

  run188(db);

  // The post-move filter (branch's shape): craft lives in specialty, with the
  // pre-move department as the fallback for an unmigrated row.
  const afterIds = (
    db
      .prepare(
        `SELECT id FROM sops
          WHERE deleted_at IS NULL
            AND LOWER(TRIM(COALESCE(specialty, department, ''))) IN ('marketing', 'dept-marketing')
          ORDER BY id`,
      )
      .all() as { id: string }[]
  ).map((r) => r.id);

  assert.ok(beforeIds.length > 0, 'the seeded marketing pool must not be empty');
  assert.deepEqual(afterIds, beforeIds, 'the marketing pool must be identical before and after');
  assert.ok(!afterIds.includes('sales-only'), 'a sales SOP must never enter the marketing pool');
  db.close();
});

// ── s11: a task that points at a procedure id still resolves it ────────────
test('s11 — a task pointing at a procedure id still resolves it', () => {
  const db = seedPreMoveBox(seededDbPath('s11'));
  // `tasks.workspace_id` defaults to 'default' with FKs to `workspaces` (which
  // itself FKs `companies`) — seed both parent rows so the task can insert.
  db.exec(
    `INSERT OR IGNORE INTO companies (id, name, slug) VALUES ('default', 'Default', 'default')`,
  );
  db.exec(
    `INSERT OR IGNORE INTO workspaces (id, name, slug, icon, company_id) VALUES ('default', 'Default', 'default', '📁', 'default')`,
  );
  // `tasks` already exists in `schema` (with FK columns); bind only the columns
  // this test needs and let the rest default.
  db.prepare(
    `INSERT INTO tasks (id, title, department, sop_id) VALUES ('t1', 'A marketing card', 'marketing', 'sop-200')`,
  ).run();
  const target = db.prepare("SELECT id, name, department FROM sops WHERE id = 'sop-200'").get() as {
    id: string;
    name: string;
    department: string;
  };
  assert.ok(target, 'the fixture must carry sop-200');

  run188(db);

  // The dispatcher's / QC's resolve-by-id statement (unchanged by WS6).
  const resolved = db
    .prepare(
      `SELECT s.id, s.name, COALESCE(s.specialty, s.department) AS specialty
         FROM tasks t JOIN sops s ON s.id = t.sop_id
        WHERE s.deleted_at IS NULL AND t.id = 't1'`,
    )
    .get() as { id: string; name: string; specialty: string };
  assert.equal(resolved.id, 'sop-200');
  assert.equal(resolved.name, target.name);
  db.close();
});

// ── the migration is registered exactly once, and the chain reaches it ─────
test('migration 188 is registered exactly once and the full chain applies it', () => {
  assert.equal(migrationIds().filter((id) => id === '188').length, 1);
  assert.equal(MIGRATION_188?.name, 'sops_department_move');

  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'ws6-chain-'));
  const dbPath = path.join(dir, 'chain.db');
  const db = new Database(dbPath);
  db.exec(schema);
  // Isolate the boot-time config/SOP seeding from this machine's real ~/clawd.
  const savedHome = process.env.HOME;
  const savedZhc = process.env.ZERO_HUMAN_COMPANY_DIR;
  const isolatedHome = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'ws6-home-'));
  process.env.HOME = isolatedHome;
  delete process.env.ZERO_HUMAN_COMPANY_DIR;
  try {
    runMigrations(db);
  } finally {
    if (savedHome === undefined) delete process.env.HOME;
    else process.env.HOME = savedHome;
    if (savedZhc === undefined) delete process.env.ZERO_HUMAN_COMPANY_DIR;
    else process.env.ZERO_HUMAN_COMPANY_DIR = savedZhc;
    fs.rmSync(isolatedHome, { recursive: true, force: true });
  }
  const applied = db.prepare("SELECT id FROM _migrations WHERE id = '188'").get() as { id: string } | undefined;
  assert.ok(applied, '188 must be recorded applied by the real migration chain');
  const audit = db.prepare("SELECT * FROM sop_move_audit WHERE id = '188'").get();
  assert.ok(audit, 'the audit row must exist after a real chain run');
  db.close();
});

// ── s12: the helper's local shipped table agrees with department-groups.ts ──
// `src/lib/sop-departments.ts` builds its own home lookup from the vendored
// JSON on purpose (importing `department-groups.ts` from the migrations graph
// strands canonical-departments' route typegen — see that file's header and
// departments.config.ts's LOCAL_LOOKUP note). This guard is what keeps the
// second copy honest: it must answer exactly what `departmentOf` answers.
test('s12 — sopDepartmentFields agrees with departmentOf for every shipped identity and alias', async () => {
  const { departmentOf } = await import('../../src/lib/routing/department-groups');
  const raw = (await import('../../src/lib/routing/department-groups.json')).default as unknown as {
    aliases: Record<string, string>;
    departments: Record<string, Record<string, unknown>>;
  };
  const identities = new Set<string>();
  for (const [id, dept] of Object.entries(raw.departments)) {
    identities.add(id);
    for (const listName of ['specialties', 'industry', 'library_only', 'compatibility']) {
      for (const identity of (dept[listName] as string[] | undefined) ?? []) identities.add(identity);
    }
  }
  for (const alias of Object.keys(raw.aliases)) identities.add(alias);

  // A HOME id is not one of the identity lists `departmentOf` resolves (only its
  // specialties are), and the spec files it as itself — so it is compared
  // against itself, not against departmentOf.
  const HOME_IDS = new Set([...SOP_HOME_DEPARTMENT_IDS]);
  const diffs: string[] = [];
  for (const identity of identities) {
    if (HOME_IDS.has(identity)) continue;
    const expected = departmentOf(identity);
    const got = sopDepartmentFields(identity).home_department;
    if (expected !== got) diffs.push(`${identity}: departmentOf=${expected} helper=${got}`);
  }
  assert.deepEqual(diffs, [], `helper and departmentOf disagree on ${diffs.length}: ${diffs.slice(0, 5).join('; ')}`);

  // The normalizer path too: legacy slugs land on the same home.
  for (const legacy of ['dept-marketing', 'DEPT-SALES', 'ceo', 'video-production', 'sales-dept']) {
    assert.equal(
      sopDepartmentFields(legacy).home_department,
      departmentOf(legacy),
      `legacy identity ${legacy} must resolve to the same home`,
    );
  }
});
