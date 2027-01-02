/**
 * Audit fix 22 (1): a recovery request is refused when the case and the job
 * do not belong together. The engine recovers the case's own job, so the
 * route never queues a recover_requested event for a mismatched pair.
 *
 * Runner: node --import tsx --test tests/unit/audit-fix-22-recover-case-job.test.ts
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const SANDBOX = fs.mkdtempSync('/tmp/cc-AFX-022-recover-');
process.env.HOME = path.join(SANDBOX, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });
process.env.OPENCLAW_PLATFORM = 'mac-mini';
process.env.PODCAST_DB_PATH = path.join(SANDBOX, 'podcast-engine.db');
process.env.PODCAST_CLIENT_ID = 'client_auditfix22_01';
process.env.MC_API_TOKEN = 'cc-AFX-022-operator-token';
delete process.env.PODCAST_CLIENT_SLUG;
delete process.env.PODCAST_INTAKE_HOOK_SECRET;

const EVENTS_DIR = path.join(SANDBOX, 'events');
const JOB_A = 'pj_auditfix22_01';
const JOB_B = 'pj_auditfix22_02';
const CASE_A = 'case_auditfix22_for_job_a';
const CASE_B = 'case_auditfix22_for_job_b';

function buildDb(dbPath: string): void {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE podcast_jobs (
      job_id TEXT PRIMARY KEY, client_id TEXT, status TEXT, resume_stage TEXT,
      show_name TEXT, host_name TEXT, failed_step TEXT, last_error TEXT,
      created_at TEXT, updated_at TEXT, product TEXT, gate TEXT
    );
    CREATE TABLE podcast_cases (
      case_id TEXT PRIMARY KEY, job_id TEXT, state TEXT, handoff INTEGER,
      kind TEXT, opened_at TEXT, last_action TEXT, last_action_at TEXT,
      last_action_by TEXT, outcome TEXT
    );
  `);
  const job = db.prepare('INSERT INTO podcast_jobs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  job.run(JOB_A, 'client_auditfix22_01', 'failed', 'publish', 'Test Show', 'Test Host', 'publish', 'upload failed', '2027-01-01 00:00:00', '2027-01-01 00:00:00', 'duo', 'none');
  job.run(JOB_B, 'client_auditfix22_01', 'failed', 'publish', 'Test Show', 'Test Host', 'publish', 'upload failed', '2027-01-01 00:00:00', '2027-01-01 00:00:00', 'duo', 'none');
  const kase = db.prepare('INSERT INTO podcast_cases VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  kase.run(CASE_A, JOB_A, 'open', 6, 'upload_failed', '2027-01-01 00:00:00', null, null, null, null);
  kase.run(CASE_B, JOB_B, 'open', 6, 'upload_failed', '2027-01-01 00:00:00', null, null, null, null);
  db.close();
}

buildDb(process.env.PODCAST_DB_PATH as string);

function eventFiles(): string[] {
  if (!fs.existsSync(EVENTS_DIR)) return [];
  return fs.readdirSync(EVENTS_DIR).filter((name) => name.startsWith('recover-') && name.endsWith('.json'));
}

async function postRecover(body: Record<string, unknown>) {
  const { POST } = await import('../../src/app/api/podcast/recover/route');
  const { NextRequest } = await import('next/server');
  const req = new NextRequest('http://localhost/api/podcast/recover', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${process.env.MC_API_TOKEN}` },
    body: JSON.stringify(body),
  });
  return POST(req);
}

after(() => {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

describe('recovery request refuses a case that belongs to another episode', () => {
  it('refuses a case id whose job is a different episode and queues nothing', async () => {
    const res = await postRecover({ jobId: JOB_A, caseId: CASE_B, action: 'resume_upload' });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error?: string; accepted?: unknown };
    assert.equal(body.accepted, undefined);
    assert.match(String(body.error), /does not belong/);
    assert.equal(eventFiles().length, 0);
  });

  it('refuses an unknown case id and queues nothing', async () => {
    const res = await postRecover({ jobId: JOB_A, caseId: 'case_auditfix22_missing', action: 'resume_upload' });
    assert.equal(res.status, 404);
    assert.equal(eventFiles().length, 0);
  });

  it('accepts a case that belongs to the job and saves the recover_requested event', async () => {
    const res = await postRecover({ jobId: JOB_A, caseId: CASE_A, action: 'resume_upload' });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { accepted?: boolean };
    assert.equal(body.accepted, true);
    const files = eventFiles();
    assert.equal(files.length, 1);
    const event = JSON.parse(fs.readFileSync(path.join(EVENTS_DIR, files[0]), 'utf8')) as {
      event?: string;
      job_id?: string;
      data?: { case_id?: string; action?: string };
    };
    assert.equal(event.event, 'recover_requested');
    assert.equal(event.job_id, JOB_A);
    assert.equal(event.data?.case_id, CASE_A);
    assert.equal(event.data?.action, 'resume_upload');
  });
});
