/**
 * B08 production assembly — the real hqSnapshotRouteDeps, not injected stubs.
 *
 * Regression for the 2026-12-25 HQ 503: snapshot-route.ts returned
 * hq_modules_not_assembled because hqSnapshotRouteDeps() was never wired.
 * This test seeds the isolated DB with company-scoped workspaces/agents/tasks/
 * hq activity, points OPENCLAW_ROOT at a real runtime dir + registry, and calls
 * the ACTUAL GET /api/hq/snapshot route bound to the production deps.
 */
import '../../_isolated-db';
process.env.MC_TENANT_SESSION_SECRET = 'hq-assembly-test-secret';
import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { getDb } from '../../../../src/lib/db';
import { hqSnapshotRouteDeps } from '../../../../src/lib/hq/snapshot-route';
import { GET } from '../../../../src/app/api/hq/snapshot/route';
import { signTenantGrant } from '../../../../src/lib/auth/tenant-context';

const HOST = 'hq-assembly.example.test';
const COMPANY = 'co-hq-assembly';
const TENANT = 'tenant-hq-assembly';
const INSTALL = 'install-hq-assembly';
const WORKSPACE = 'ws-hq-assembly';
const HEAD = 'agent-hq-head';
const RUNTIME = 'rt-hq-head';

function registerSelfTenant(): void {
  process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
    [HOST]: { tenantId: TENANT, companyId: COMPANY, kind: 'self', installationId: INSTALL },
  });
}

async function sessionCookie(): Promise<string> {
  const token = await signTenantGrant({
    purpose: 'session', tenantId: TENANT, companyId: COMPANY, subject: 'owner:hq-assembly',
    host: HOST, installationId: INSTALL, exp: Date.now() / 1000 + 3600, nonce: 'hq-assembly',
  });
  return `mc_tenant_session=${token}`;
}

function req(cookie?: string): NextRequest {
  const headers: Record<string, string> = { host: HOST };
  if (cookie) headers.cookie = cookie;
  return new NextRequest(`https://${HOST}/api/hq/snapshot`, { headers });
}

function ensureHqTables(): void {
  const db = getDb();
  db.exec(`CREATE TABLE IF NOT EXISTS hq_activity (
    seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, company_id TEXT NOT NULL,
    source_key TEXT NOT NULL, content_hash TEXT NOT NULL, kind TEXT NOT NULL, task_id TEXT,
    actor_agent_id TEXT, recipient_agent_id TEXT, from_workspace_id TEXT, to_workspace_id TEXT,
    exchange_id TEXT, phase TEXT, payload_json TEXT NOT NULL, occurred_at TEXT,
    received_at TEXT NOT NULL, payload_bytes INTEGER NOT NULL DEFAULT 0,
    UNIQUE(company_id, source_key))`);
  db.exec(`CREATE TABLE IF NOT EXISTS hq_activity_state (
    company_id TEXT PRIMARY KEY, high_seq INTEGER NOT NULL, pruned_through_seq INTEGER NOT NULL,
    capture_state TEXT NOT NULL, retained_bytes INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL)`);
}

function seed(): void {
  const db = getDb();
  ensureHqTables();
  db.prepare('INSERT OR IGNORE INTO companies (id, name, slug) VALUES (?, ?, ?)').run(COMPANY, 'HQ Assembly Co', 'hq-assembly-co');
  db.prepare('INSERT OR IGNORE INTO companies (id, name, slug) VALUES (?, ?, ?)').run('co-hq-foreign', 'Foreign Co', 'foreign-co');
  db.prepare(`INSERT OR REPLACE INTO workspaces
      (id, name, slug, company_id, head_agent_id, sort_order, archived_at)
      VALUES (?, 'Assembly Dept', 'assembly-dept', ?, NULL, 10, NULL)`)
    .run(WORKSPACE, COMPANY);
  db.prepare(`INSERT OR REPLACE INTO workspaces
      (id, name, slug, company_id, head_agent_id, sort_order, archived_at)
      VALUES ('ws-hq-archived', 'Archived Dept', 'archived-dept', ?, NULL, 20, '2026-12-01 00:00:00')`)
    .run(COMPANY);
  db.prepare(`INSERT OR REPLACE INTO workspaces
      (id, name, slug, company_id, head_agent_id, sort_order, archived_at)
      VALUES ('ws-hq-foreign', 'Foreign Dept', 'foreign-dept', 'co-hq-foreign', NULL, 30, NULL)`)
    .run();
  db.prepare(`INSERT OR REPLACE INTO agents
      (id, name, role, workspace_id, status, is_master, specialist_type, openclaw_agent_id, updated_at, is_active)
      VALUES (?, 'Assembly Head', 'Department Head', ?, 'working', 0, 'permanent', ?, '2026-12-25 12:00:00', 1)`)
    .run(HEAD, WORKSPACE, RUNTIME);
  db.prepare('UPDATE workspaces SET head_agent_id = ? WHERE id = ?').run(HEAD, WORKSPACE);
  db.prepare(`INSERT OR REPLACE INTO agents
      (id, name, role, workspace_id, status, is_master, specialist_type, updated_at, is_active)
      VALUES ('agent-hq-foreign', 'Foreign Head', 'Department Head', 'ws-hq-foreign', 'standby', 0, 'permanent', '2026-12-25 12:00:00', 1)`)
    .run();
  db.prepare(`INSERT OR REPLACE INTO tasks
      (id, title, status, assigned_agent_id, workspace_id) VALUES ('task-hq-open', 'Open HQ task', 'in_progress', ?, ?)`)
    .run(HEAD, WORKSPACE);
  db.prepare(`INSERT OR REPLACE INTO tasks
      (id, title, status, assigned_agent_id, workspace_id) VALUES ('task-hq-done', 'Done HQ task', 'done', ?, ?)`)
    .run(HEAD, WORKSPACE);
  db.prepare('DELETE FROM hq_activity WHERE company_id = ?').run(COMPANY);
  db.prepare('DELETE FROM hq_activity_state WHERE company_id = ?').run(COMPANY);
  db.prepare(`INSERT INTO hq_activity (id, company_id, source_key, content_hash, kind, task_id, actor_agent_id, phase, payload_json, received_at)
      VALUES ('evt-hq-assembly', ?, 'key-hq-assembly', 'hash', 'task', 'task-hq-open', ?, 'created', '{"status":"in_progress","previousStatus":null}', '2026-12-25T12:00:00Z')`)
    .run(COMPANY, HEAD);
  db.prepare(`INSERT INTO hq_activity_state (company_id, high_seq, pruned_through_seq, capture_state, retained_bytes, updated_at)
      SELECT ?, MAX(seq), 0, 'ok', 0, '2026-12-25T12:00:00Z' FROM hq_activity WHERE company_id = ?`)
    .run(COMPANY, COMPANY);
}

test('hqSnapshotRouteDeps returns the three REAL collaborators (no not-assembled throw)', async () => {
  const deps = await hqSnapshotRouteDeps();
  assert.equal(typeof deps.loadRoster, 'function');
  assert.equal(typeof deps.buildLayout, 'function');
  assert.equal(typeof deps.projectEvent, 'function');
});

test('production GET /api/hq/snapshot: 200 scoped roster from real DB reads (no 503 hq_modules_not_assembled)', async () => {
  const runtimeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hq-assembly-runtime-'));
  fs.mkdirSync(path.join(runtimeRoot, 'agents', RUNTIME), { recursive: true });
  fs.writeFileSync(path.join(runtimeRoot, 'openclaw.json'), JSON.stringify({ agents: { list: [{ id: RUNTIME }] } }));
  process.env.OPENCLAW_ROOT = runtimeRoot;
  registerSelfTenant();
  seed();
  const cookie = await sessionCookie();
  const response = await GET(req(cookie));
  assert.equal(response.status, 200, `expected assembled snapshot, got ${response.status}`);
  const body = await response.json() as {
    schemaVersion: number; companyId: string; roster: Array<{ id: string; headAgentId: string | null; agents: Array<{ id: string; runtimeBound: boolean; canTalk: boolean; runtimeAgentId: string | null; activeTaskIds: string[] }> }>;
    layout: { revision: string }; layoutRevision: string; activities: Array<{ id: string; actorLabel: string | null }>; taskLinks: Array<{ taskId: string }>; highSeq: number;
  };
  assert.equal(body.schemaVersion, 1);
  assert.equal(body.companyId, COMPANY);
  const dept = body.roster.find((row) => row.id === WORKSPACE);
  assert.ok(dept, 'the active company workspace must be in the roster');
  assert.equal(dept.headAgentId, HEAD);
  const head = dept.agents.find((agent) => agent.id === HEAD);
  assert.ok(head, 'the active workspace agent must be in the roster');
  assert.equal(head.runtimeBound, true);
  assert.equal(head.runtimeAgentId, RUNTIME);
  assert.deepEqual(head.activeTaskIds, ['task-hq-open'], 'only open, non-archived assigned work links');
  assert.equal(body.roster.some((row) => row.id === 'ws-hq-archived'), false, 'archived/company rows stay out of active roster');
  assert.equal(body.roster.some((row) => row.id === 'ws-hq-foreign'), false, 'foreign company row must never leak');
  assert.equal(JSON.stringify(body).includes('foreign-dept'), false);
  assert.equal(body.layout.revision, body.layoutRevision);
  assert.deepEqual(body.activities.map((event) => event.id), ['evt-hq-assembly']);
  assert.equal(body.activities[0].actorLabel, 'Assembly Head');
  assert.ok(body.taskLinks.some((link) => link.taskId === 'task-hq-open'));
  assert.ok(body.highSeq > 0);
  fs.rmSync(runtimeRoot, { recursive: true, force: true });
});

test('production GET /api/hq/snapshot: unauthenticated remains 401 before any read', async () => {
  registerSelfTenant();
  const response = await GET(req());
  assert.equal(response.status, 401);
  const body = await response.json() as { error: { code: string } };
  assert.equal(body.error.code, 'unauthenticated');
});
