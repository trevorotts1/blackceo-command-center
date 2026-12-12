import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { migrations } from '../../src/lib/db/migrations';

const M192 = migrations.find((m) => m.id === '192');

test('H6: migration 192 stamps legacy operations/creative/hr/it workspaces, idempotent, operator value preserved', () => {
  assert.ok(M192, 'migration 192 exists');
  assert.equal(M192!.name, 'workspace_department_group_legacy_restamp');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'h6-legacy-'));
  const db = new Database(path.join(dir, 'fixture.db'));
  try {
    db.exec(`CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, slug TEXT NOT NULL UNIQUE, department_group TEXT);`);
    const ins = db.prepare('INSERT INTO workspaces (id, name, slug, department_group) VALUES (?, ?, ?, ?)');
    ins.run('operations', 'Operations', 'operations', null);
    ins.run('creative', 'Creative', 'creative', null);
    ins.run('hr', 'HR / People', 'hr', null);
    ins.run('it', 'IT / Tech', 'it', null);
    ins.run('sales', 'Sales', 'sales', 'customer-success');
    ins.run('my-own-team', 'My Own Team', 'my-own-team', null);
    M192!.up(db);
    const got = Object.fromEntries((db.prepare('SELECT id, department_group FROM workspaces').all() as {id:string; department_group:string|null}[]).map((r) => [r.id, r.department_group]));
    assert.equal(got['operations'], 'operations-delivery');
    assert.equal(got['creative'], 'creative-media');
    assert.equal(got['hr'], 'operations-delivery');
    assert.equal(got['it'], 'quality-reliability');
    assert.equal(got['sales'], 'customer-success', 'operator-set value preserved');
    assert.equal(got['my-own-team'], null, 'custom team never force-filed');
    const before = JSON.stringify(got);
    M192!.up(db);
    const after = Object.fromEntries((db.prepare('SELECT id, department_group FROM workspaces').all() as {id:string; department_group:string|null}[]).map((r) => [r.id, r.department_group]));
    assert.equal(JSON.stringify(after), before, 'second run true no-op, no duplicates');
    assert.equal((db.prepare('SELECT COUNT(*) AS n FROM workspaces').get() as {n:number}).n, 6);
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});
