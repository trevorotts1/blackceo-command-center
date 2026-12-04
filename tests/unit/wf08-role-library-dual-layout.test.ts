/**
 * WF-08 — the role-library importer walks BOTH layouts.
 *
 * Plan: FABLE-PLAN-full-consolidation-NOW.md § WF-08 (SUP-1796407943, Wave 1).
 *
 * The layout move is:
 *   OLD  departments/<specialty>/<NN-role>/how-to.md
 *   NEW  departments/<department>/<specialty>/<NN-role>/how-to.md
 *
 * The SOP key MUST stay `role-library:<specialty>/<role>`, so a box that is
 * migrated keeps exactly the same SOP rows — same ids, same embeddings, nothing
 * soft-deleted — with pruning left OFF (the default).
 *
 * Proves, on one fixture database:
 *   1. Import from an old-layout tree, then from the migrated tree:
 *      - the set of slugs is identical,
 *      - each slug keeps the SAME sop id (so sop_embeddings.sop_id is stable),
 *      - the second run inserts nothing and soft-deletes nothing.
 *   2. A half-migrated tree (one specialty flat, one nested, one present in both)
 *      imports each role exactly once.
 *   3. shared-utils/embedding_health.py passes against the fixture SOP store.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const ROOT = path.resolve(__dirname, '../..');

function writeHowTo(dir: string, title: string) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'how-to.md'),
    `# ${title}\n\n${title} runs the first line of its procedure.\n\n## Section 9: SOPs\n\n### SOP 9.1 Intake\nRead the request.\n\n### SOP 9.2 Deliver\nSend the deliverable.\n`,
  );
}

/** departments/<specialty>/<NN-role>/how-to.md */
function buildOldLayout(base: string) {
  writeHowTo(path.join(base, 'marketing', '01-content-strategist'), 'Content Strategist');
  writeHowTo(path.join(base, 'sales', '02-closer'), 'Closer');
  writeHowTo(path.join(base, 'creative-media', '03-producer'), 'Producer');
}

/** departments/<department>/<specialty>/<NN-role>/how-to.md */
function buildNewLayout(base: string) {
  writeHowTo(path.join(base, 'marketing-growth', 'marketing', '01-content-strategist'), 'Content Strategist');
  writeHowTo(path.join(base, 'sales-partnerships', 'sales', '02-closer'), 'Closer');
  writeHowTo(path.join(base, 'creative-media', 'creative-media', '03-producer'), 'Producer');
}

test('WF-08: old layout -> migrated tree keeps every sop id, every embedding id, zero soft deletes', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf08-rolelib-'));
  process.env.DATABASE_PATH = path.join(tmp, 'mission-control.test.db');
  process.env.DISABLE_QC_AUTO_SCORER = 'true';
  process.env.OPENCLAW_ROOT = path.join(tmp, 'no-openclaw');
  delete process.env.ROLE_LIBRARY_PATH;
  delete process.env.ZERO_HUMAN_COMPANY_DIR;

  const oldTree = path.join(tmp, 'old', 'departments');
  const newTree = path.join(tmp, 'new', 'departments');
  buildOldLayout(oldTree);
  buildNewLayout(newTree);

  const db = await import('../../src/lib/db/index');
  const importer = await import('../../src/lib/role-library-import');

  // 1. Old layout.
  const first = importer.importRoleLibrary({ departmentsPath: oldTree });
  assert.equal(first.inserted, 3, 'three roles imported from the old layout');
  assert.equal(first.pruned, 0, 'pruning is OFF by default');

  const rows1 = db.queryAll<{ id: string; slug: string; department: string }>(
    "SELECT id, slug, department FROM sops WHERE source = 'role-library' AND deleted_at IS NULL ORDER BY slug",
  );
  assert.equal(rows1.length, 3);
  assert.deepEqual(
    rows1.map((r) => r.slug),
    ['role-library:creative-media/producer', 'role-library:marketing/content-strategist', 'role-library:sales/closer'],
    'keys keep role-library:<specialty>/<role>',
  );

  // Seed one embedding row per SOP id — the identifiers the test must preserve.
  const now = new Date().toISOString();
  for (const row of rows1) {
    db.run(
      `INSERT INTO sop_embeddings (sop_id, embedding, embedding_model, embedding_dims, embedded_at)
       VALUES (?, ?, 'gemini-embedding-2', 3072, ?)`,
      [row.id, Buffer.alloc(1), now],
    );
  }

  // 2. Migrated tree on the SAME database.
  const second = importer.importRoleLibrary({ departmentsPath: newTree });
  assert.equal(second.inserted, 0, 'the migrated tree inserts nothing new');
  assert.equal(second.updated, 3, 'the same three rows are updated in place');
  assert.equal(second.pruned, 0, 'pruning stays off');

  const rows2 = db.queryAll<{ id: string; slug: string; department: string }>(
    "SELECT id, slug, department FROM sops WHERE source = 'role-library' AND deleted_at IS NULL ORDER BY slug",
  );
  assert.deepEqual(
    rows2.map((r) => [r.slug, r.department]),
    rows1.map((r) => [r.slug, r.department]),
    'slug set AND department (the specialty) are identical',
  );
  assert.deepEqual(rows2.map((r) => r.id), rows1.map((r) => r.id), 'the set of sop_id is identical');

  const emb = db.queryAll<{ sop_id: string }>('SELECT sop_id FROM sop_embeddings ORDER BY sop_id');
  assert.deepEqual(
    emb.map((r) => r.sop_id),
    rows1.map((r) => r.id).sort(),
    'sop_embeddings row identifiers are identical',
  );

  const deleted = db.queryAll<{ n: number }>('SELECT COUNT(*) AS n FROM sops WHERE deleted_at IS NOT NULL');
  assert.equal(deleted[0].n, 0, 'zero rows soft-deleted');

  // 3. Embedding health passes against this fixture store.
  const health = spawnSync(
    'python3',
    [path.join(ROOT, 'shared-utils', 'embedding_health.py'), '--sop-db', process.env.DATABASE_PATH!, '--format', 'json'],
    { encoding: 'utf8' },
  );
  assert.equal(health.status, 0, `embedding_health.py exit 0 (stderr: ${health.stderr})`);
  const report = JSON.parse(health.stdout);
  assert.equal(report.sop_index.available, true, 'sop store is available');
  assert.equal(report.sop_index.total_rows, 3, 'all three embeddings counted');
  assert.equal(report.sop_index.stale_rows, 0, 'no retired-model rows');
  assert.equal(report.sop_index.foreign_provider_rows, 0, 'all rows on the canonical provider');
  assert.equal(report.sop_index.degraded, false, 'the SOP store itself is healthy');

  // 4. A row absent from disk is NOT pruned when pruning is off.
  const strayId = 'stray-role-library-row';
  db.run(
    `INSERT INTO sops (id, name, slug, description, version, department, role, source, task_keywords, steps, created_at, updated_at)
     VALUES (?, 'Stray', 'role-library:stray/role', 'stray', 1, 'stray', 'role', 'role-library', '', '[]', ?, ?)`,
    [strayId, now, now],
  );
  importer.importRoleLibrary({ departmentsPath: newTree });
  const stray = db.queryOne<{ deleted_at: string | null }>('SELECT deleted_at FROM sops WHERE id = ?', [strayId]);
  assert.equal(stray!.deleted_at, null, 'pruning OFF must never soft-delete an absent role');
});

test('WF-08: a half-migrated tree imports every role exactly once', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf08-rolelib-half-'));
  process.env.DATABASE_PATH = path.join(tmp, 'mission-control.half.db');
  process.env.DISABLE_QC_AUTO_SCORER = 'true';
  process.env.OPENCLAW_ROOT = path.join(tmp, 'no-openclaw');
  delete process.env.ROLE_LIBRARY_PATH;
  delete process.env.ZERO_HUMAN_COMPANY_DIR;

  const tree = path.join(tmp, 'departments');
  // Flat (not yet moved)
  writeHowTo(path.join(tree, 'marketing', '01-content-strategist'), 'Content Strategist');
  // Nested (moved)
  writeHowTo(path.join(tree, 'sales-partnerships', 'sales', '02-closer'), 'Closer');
  // Present in BOTH spellings — one logical role
  writeHowTo(path.join(tree, 'creative-media', '03-producer'), 'Producer');
  writeHowTo(path.join(tree, 'creative-media', 'creative-media', '03-producer'), 'Producer');

  const db = await import('../../src/lib/db/index');
  const importer = await import('../../src/lib/role-library-import');

  const result = importer.importRoleLibrary({ departmentsPath: tree });
  // This process reuses the DB module bound by the first test, so these three
  // slugs already exist and are updated rather than inserted. The contract under
  // test is discovery: a role present in BOTH spellings is emitted once.
  assert.equal(result.scanned_roles, 3, 'three logical roles, each discovered once');
  assert.equal(result.inserted + result.updated, 3, 'each logical role written once');

  // Exclude the deliberate prune probe the first test left behind.
  const rows = db.queryAll<{ slug: string }>(
    "SELECT slug FROM sops WHERE source = 'role-library' AND deleted_at IS NULL AND id != 'stray-role-library-row' ORDER BY slug",
  );
  assert.deepEqual(rows.map((r) => r.slug), [
    'role-library:creative-media/producer',
    'role-library:marketing/content-strategist',
    'role-library:sales/closer',
  ]);
});
