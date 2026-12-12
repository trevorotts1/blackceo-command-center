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
 *   4. A REAL migrated tree — nested folders, the relative old-path symlinks
 *      `migrate-departments-to-ten.py` leaves behind, and a top-level custom
 *      team — imported with `pruneMissing: true`: the same keys as the old
 *      layout, each role exactly once, and zero rows soft-deleted. Runs in its
 *      own child process because this file's DB module is already bound to the
 *      first test's database by the time it would run.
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
  assert.equal(second.updated, 0, 'unchanged rows are skipped, not updated');
  assert.equal(second.skipped, 3, 'the same three rows are skipped as unchanged');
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
  assert.equal(result.inserted + result.updated + result.skipped, 3, 'each logical role accounted once (rows already exist, unchanged -> skipped)');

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

/* ───────── Test 4 — a REAL migrated tree: nested + old-path links + custom team ───────── */

test('WF-08: nested tree + relative old-path links + a top-level custom team give the same keys, each once, zero soft deletes under pruneMissing', () => {
  // Runs in a CHILD process: this file's DB module is already bound to the first
  // test's database, and PRUNE proof needs a store this test alone owns (the
  // first test deliberately leaves a stray row that pruning WOULD remove).
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wf08-rolelib-real-'));
  const childSrc = `
import fs from 'node:fs';
import path from 'node:path';

const base = process.env.WF08_TREE;
function writeHowTo(dir, title) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'how-to.md'),
    '# ' + title + '\\n\\n' + title + ' runs the first line of its procedure.\\n\\n## Section 9: SOPs\\n\\n### SOP 9.1 Intake\\nRead the request.\\n',
  );
}

const tree = path.join(base, 'departments');
// NESTED (the migrated real location): departments/<department>/<specialty>/<role>/
writeHowTo(path.join(tree, 'marketing-growth', 'marketing', '01-content-strategist'), 'Content Strategist');
writeHowTo(path.join(tree, 'sales-partnerships', 'sales', '02-closer'), 'Closer');
// The RELATIVE old-path link migrate-departments-to-ten.py leaves behind:
// departments/<specialty> -> <department>/<specialty>
fs.symlinkSync(path.join('marketing-growth', 'marketing'), path.join(tree, 'marketing'), 'dir');
fs.symlinkSync(path.join('sales-partnerships', 'sales'), path.join(tree, 'sales'), 'dir');
// A top-level CUSTOM team (not one of the ten departments), flat as a client's own tree.
writeHowTo(path.join(tree, 'acme-launch-team', '01-launch-lead'), 'Launch Lead');

const importer = await import(path.join(process.env.WF08_REPO, 'src/lib/role-library-import.ts'));
const db = await import(path.join(process.env.WF08_REPO, 'src/lib/db/index.ts'));

const first = importer.importRoleLibrary({ departmentsPath: tree, pruneMissing: true });
const afterFirst = db.queryAll("SELECT slug, deleted_at FROM sops WHERE source = 'role-library' ORDER BY slug");
const second = importer.importRoleLibrary({ departmentsPath: tree, pruneMissing: true });
const afterSecond = db.queryAll("SELECT slug, deleted_at FROM sops WHERE source = 'role-library' ORDER BY slug");

process.stdout.write('RESULT=' + JSON.stringify({
  first,
  second,
  slugsFirst: afterFirst.map((r) => r.slug),
  slugsSecond: afterSecond.map((r) => r.slug),
  softDeleted: afterSecond.filter((r) => r.deleted_at != null).length,
  totalRows: afterSecond.length,
}) + '\\n');
`;
  const childFile = path.join(tmp, 'dual-layout-real-child.mjs');
  fs.writeFileSync(childFile, childSrc);

  try {
    const r = spawnSync(process.execPath, ['--import', 'tsx', childFile], {
      cwd: ROOT,
      timeout: 120000,
      killSignal: 'SIGKILL',
      encoding: 'utf8',
      env: {
        ...process.env,
        HOME: tmp,
        WF08_TREE: tmp,
        WF08_REPO: ROOT,
        DATABASE_PATH: path.join(tmp, 'mission-control.real.db'),
        DISABLE_QC_AUTO_SCORER: 'true',
        OPENCLAW_ROOT: path.join(tmp, 'no-openclaw'),
        ROLE_LIBRARY_PATH: '',
        ZERO_HUMAN_COMPANY_DIR: '',
      },
    });
    assert.equal(r.status, 0, `child exited ${r.status}. stderr: ${r.stderr ?? ''}`);
    const line = (r.stdout ?? '').split('\n').find((l) => l.startsWith('RESULT='));
    assert.ok(line, `child printed no RESULT line. stdout: ${r.stdout ?? ''}`);
    const out = JSON.parse(line.slice('RESULT='.length));

    const expected = [
      'role-library:acme-launch-team/launch-lead',
      'role-library:marketing/content-strategist',
      'role-library:sales/closer',
    ];

    // Each logical role discovered ONCE: the old-path link re-presents the same
    // folder, and the duplicate is skipped rather than emitted.
    assert.equal(out.first.scanned_roles, 3, 'three logical roles, each discovered once');
    assert.equal(out.first.inserted, 3, 'all three inserted on the first pass');
    assert.equal(out.first.pruned, 0, 'nothing pruned on the first pass');

    // SAME KEYS as the old flat layout — role-library:<specialty>/<role>.
    assert.deepEqual(out.slugsFirst, expected, 'the migrated tree keeps the old-layout keys');

    // Re-run: no insert, no prune, same rows.
    assert.equal(out.second.inserted, 0, 'second pass inserts nothing');
    assert.equal(out.second.updated, 0, 'second pass updates nothing (unchanged skipped)');
    assert.equal(out.second.skipped, 3, 'second pass skips the same three as unchanged');
    assert.equal(out.second.pruned, 0, 'second pass prunes nothing');
    assert.deepEqual(out.slugsSecond, expected, 'the key set is stable across passes');

    // The PRUNE-specific invariant the F-24 case exists for.
    assert.equal(out.softDeleted, 0, 'ZERO rows soft-deleted under pruneMissing');
    assert.equal(out.totalRows, 3, 'exactly three role-library rows, none retired');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
