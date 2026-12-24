/**
 * U32a — Command Center side of U32 (acceptance rows U32a-AT41 and U32a-AT43).
 *
 * AT41: create a card; the interview link is on the card and the chat address is
 *       kept on it (the onboarding side sends the link to chat — U32b).
 * AT43: the board never blocks the run. A card whose bound run folder ledger
 *       says done closes to done WITHOUT a certificate (the certificate is
 *       still recorded when present). With the board address unset the gate
 *       makes no network call; with the board back, one sync closes the card.
 *       An unfinished ledger, a missing unit file, or another task's run folder
 *       never closes the card — the certificate requirement stays in force.
 *
 * Drives the REAL route handlers, the REAL gate and an isolated temp DB/folders.
 * No network, no real home folder, no client box, no paid call, no watchdog.
 *
 *   node --import tsx --test tests/unit/presentation-dept-U32a.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, createHmac } from 'node:crypto';
import { NextRequest } from 'next/server';

// Set every path BEFORE any app module is imported.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'u32a-cc-'));
const RUNS_ROOT = path.join(ROOT, 'runs');
const OPERATOR_ROOT = path.join(ROOT, 'operator-runs');
const HOME = path.join(ROOT, 'home');
for (const dir of [RUNS_ROOT, OPERATOR_ROOT, HOME]) fs.mkdirSync(dir, { recursive: true });

const WEBHOOK_SECRET = 'u32a-test-webhook-secret';
process.env.DATABASE_PATH = path.join(ROOT, 'mission-control.test.db');
process.env.HOME = HOME;
process.env.WEBHOOK_SECRET = WEBHOOK_SECRET;
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';
process.env.OPENCLAW_ROOT = path.join(ROOT, 'openclaw-root');
process.env.PRESENTATION_RUNS_DIRS = `!${RUNS_ROOT}`;
process.env.PRESENTATION_OPERATOR_RUNS_DIR = OPERATOR_ROOT;
delete process.env.COMMAND_CENTER_URL;
delete process.env.MISSION_CONTROL_URL;
delete process.env.MC_API_TOKEN;
delete process.env.COMPANY_SLUG;
delete process.env.MC_COMPANY_ID;
delete process.env.PRESENTATION_REQUESTER_CHAT_ID;

process.on('exit', () => {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true });
  } catch {
    /* best-effort cleanup: never masks a test result */
  }
});

type DbModule = typeof import('../../src/lib/db');
type GateModule = typeof import('../../src/lib/presentations-cert-gate');
type RunBindingsModule = typeof import('../../src/lib/presentation-run-bindings');
type PersonaModule = typeof import('../../src/lib/persona-conformance');

let run: DbModule['run'];
let queryOne: DbModule['queryOne'];
let closeDb: DbModule['closeDb'];
let PATCH: (req: NextRequest, ctx: { params: Promise<{ id: string }> }) => Promise<Response>;
let ingestPOST: (req: NextRequest) => Promise<Response>;
let bulkPOST: (req: NextRequest) => Promise<Response>;
let gate: GateModule;
let persona: PersonaModule;
let registerPresentationRun: RunBindingsModule['registerPresentationRun'];

let WS_ID = 'ws-u32a-presentations';
const CERT = 'a'.repeat(64);
const LINK = 'https://interview.example.test/i/abc123';

test.before(async () => {
  const db = (await import('../../src/lib/db')) as DbModule;
  run = db.run;
  queryOne = db.queryOne;
  closeDb = db.closeDb;
  db.getDb(); // full migration chain

  const now = new Date().toISOString();
  run(
    `INSERT OR IGNORE INTO companies (id, name, slug, config, created_at, updated_at)
     VALUES ('default', 'Default', 'default', '{}', ?, ?)`,
    [now, now],
  );
  // The migration chain already seeds the presentations workspace; use it when
  // present, else seed one under the default company.
  const existingPres = queryOne<{ id: string }>(
    `SELECT id FROM workspaces WHERE lower(slug) = 'presentations' AND archived_at IS NULL LIMIT 1`,
  );
  if (existingPres?.id) {
    WS_ID = existingPres.id;
  } else {
    run(
      `INSERT INTO workspaces (id, slug, name, icon, company_id, sort_order, created_at, updated_at)
       VALUES (?, 'presentations', 'Presentations', 'P', 'default', 1, ?, ?)`,
      [WS_ID, now, now],
    );
  }

  PATCH = (await import('../../src/app/api/tasks/[id]/route')).PATCH as typeof PATCH;
  ingestPOST = (await import('../../src/app/api/tasks/ingest/route')).POST as typeof ingestPOST;
  bulkPOST = (await import('../../src/app/api/tasks/bulk/route')).POST as typeof bulkPOST;
  gate = await import('../../src/lib/presentations-cert-gate');
  persona = await import('../../src/lib/persona-conformance');
  ({ registerPresentationRun } = await import('../../src/lib/presentation-run-bindings'));
});

test.after(() => {
  try {
    if (typeof closeDb === 'function') closeDb();
  } catch {
    /* best-effort */
  }
});

// ── Helpers ──────────────────────────────────────────────────────────────────

interface RunFiles {
  state?: string;
  unitsState?: string;
  unitFile?: string | null;
  writeUnits?: boolean;
  writeLedger?: boolean;
  ledgerEvent?: string;
}

function makeRun(name: string, opts: RunFiles = {}): { dir: string; file: string } {
  const dir = path.join(RUNS_ROOT, name);
  fs.mkdirSync(path.join(dir, 'copy'), { recursive: true });
  const rel = 'copy/slide-001.json';
  const file = path.join(dir, rel);
  if (opts.unitFile !== null) fs.writeFileSync(file, '{"slide":1}');
  fs.writeFileSync(
    path.join(dir, 'RUN.json'),
    JSON.stringify({ run: name, title: 'A small talk', state: opts.state ?? 'done' }),
  );
  if (opts.writeUnits !== false) {
    fs.writeFileSync(
      path.join(dir, 'units.json'),
      JSON.stringify({
        run: name,
        units: {
          'copy/slide-001': {
            lane: 'deck',
            state: opts.unitsState ?? 'done',
            file: opts.unitFile === undefined ? rel : opts.unitFile,
          },
        },
      }),
    );
  }
  if (opts.writeLedger !== false) {
    const line = {
      t: '2026-12-22T21:15:04-05:00',
      lane: 'deck',
      unit: 'copy/slide-001',
      event: opts.ledgerEvent ?? 'done',
      rung: 1,
      ...(opts.ledgerEvent && opts.ledgerEvent !== 'done' && opts.ledgerEvent !== 'skipped_done'
        ? {}
        : { file: opts.unitFile === undefined ? rel : opts.unitFile }),
    };
    fs.writeFileSync(path.join(dir, 'ledger.jsonl'), `${JSON.stringify(line)}\n`);
  }
  return { dir, file };
}

function insertTask(opts: { status?: string; source?: string | null } = {}): string {
  const id = `u32a-${Math.random().toString(36).slice(2, 10)}`;
  const now = new Date().toISOString();
  run(
    `INSERT INTO tasks (id, title, description, status, priority, workspace_id, business_id, department, source, created_at, updated_at)
     VALUES (?, 'A small talk', 'seeded', ?, 'medium', ?, 'default', 'presentations', ?, ?, ?)`,
    [id, opts.status ?? 'in_progress', WS_ID, opts.source ?? null, now, now],
  );
  return id;
}

function bindRun(taskId: string, runDir: string): void {
  const bound = registerPresentationRun({ taskId, runRoot: runDir });
  assert.equal(bound.ok, true, `run binding registered: ${bound.error ?? ''}`);
}

function addDeliverable(taskId: string, file: string): void {
  run(
    `INSERT INTO task_deliverables (id, task_id, deliverable_type, title, path, created_at)
     VALUES (?, ?, 'file', 'Finished file', ?, ?)`,
    [`d-${taskId}-${Math.random().toString(36).slice(2, 8)}`, taskId, file, new Date().toISOString()],
  );
}

function callPatch(taskId: string, body: Record<string, unknown>, email: string | null = null): Promise<Response> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (email) headers['cf-access-authenticated-user-email'] = email;
  const req = new NextRequest(`http://localhost/api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    headers,
    body: JSON.stringify(body),
  });
  return PATCH(req, { params: Promise.resolve({ id: taskId }) });
}

function callBulk(body: Record<string, unknown>): Promise<Response> {
  const req = new NextRequest('http://localhost/api/tasks/bulk', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return bulkPOST(req);
}

function callIngest(payload: Record<string, unknown>): Promise<Response> {
  const rawBody = JSON.stringify(payload);
  const req = new NextRequest('http://localhost/api/tasks/ingest', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-webhook-signature': createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex'),
    },
    body: rawBody,
  });
  return ingestPOST(req);
}

// ── AT41 — create a card with the interview link on it ───────────────────────

test('U32a-AT41: create a card from the start payload; the interview link is on the card with the chat address, within 15 seconds', async () => {
  const title = `Q1 launch talk ${path.basename(ROOT)}`;
  const runId = `new-run-${path.basename(ROOT)}`;
  const description = `Build my launch talk\n\nInterview link: ${LINK}`;
  const idempotencyKey = createHash('sha256').update(`${runId}${title}`).digest('hex');

  const started = Date.now();
  const res = await callIngest({
    title,
    description,
    priority: 'normal',
    source: 'build_deck',
    source_ref: runId,
    department_slug: 'presentations',
    persona: 'Director of Presentations',
    external_session_id: runId,
    idempotency_key: idempotencyKey,
    requester_chat_id: 'chat-42',
    requester_channel: 'telegram',
  });
  const bodyText = await res.text();
  const elapsed = Date.now() - started;
  assert.equal(res.status, 201, `expected 201, got ${res.status}: ${bodyText}`);
  assert.ok(elapsed < 15_000, `card creation took ${elapsed}ms, budget is 15s`);

  const body = JSON.parse(bodyText) as {
    task_id?: string;
    deduped?: boolean;
    reply_route?: { requester_chat_id?: string | null; requester_channel?: string | null };
  };
  assert.ok(body.task_id, 'ingest must return the created card id');
  assert.equal(body.deduped, false);
  assert.equal(body.reply_route?.requester_chat_id, 'chat-42');
  assert.equal(body.reply_route?.requester_channel, 'telegram');

  const card = queryOne<{
    title: string;
    description: string | null;
    requester_chat_id: string | null;
    requester_channel: string | null;
    workspace_id: string | null;
    department: string | null;
    source: string | null;
  }>(
    `SELECT title, description, requester_chat_id, requester_channel, workspace_id, department, source
       FROM tasks WHERE id = ?`,
    [body.task_id!],
  );
  assert.ok(card, 'card row must exist');
  assert.equal(card!.title, title);
  assert.equal(card!.description?.includes(`Interview link: ${LINK}`), true, 'the interview link is on the card');
  assert.equal(card!.requester_chat_id, 'chat-42', 'the chat address is kept on the card for the chat send');
  assert.equal(card!.requester_channel, 'telegram');
  assert.ok(card!.workspace_id, 'card lands in a workspace');
  const ws = queryOne<{ slug: string | null }>('SELECT slug FROM workspaces WHERE id = ?', [card!.workspace_id!]);
  assert.equal(ws?.slug, 'presentations', 'card lands in the presentations workspace');
  assert.equal(card!.department, 'presentations');
  assert.equal(card!.source, 'build_deck');

  // Exactly one card for this start (a retry with the same key reuses it).
  const retry = await callIngest({
    title,
    description,
    priority: 'normal',
    source: 'build_deck',
    source_ref: runId,
    department_slug: 'presentations',
    persona: 'Director of Presentations',
    external_session_id: runId,
    idempotency_key: idempotencyKey,
    requester_chat_id: 'chat-42',
    requester_channel: 'telegram',
  });
  assert.equal(retry.status, 200, 'a repeated start returns the existing card');
  const retryBody = (await retry.json()) as { task_id?: string; deduped?: boolean };
  assert.equal(retryBody.task_id, body.task_id);
  assert.equal(retryBody.deduped, true);
  const count = queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM tasks WHERE id = ?', [body.task_id!]);
  assert.equal(count!.n, 1);
});

// ── AT43 — ledger says done; board never blocks ──────────────────────────────

test('U32a-AT43: with the board address unset the ledger says done and one sync closes the card without a certificate (no network)', async () => {
  assert.equal(process.env.COMMAND_CENTER_URL, undefined);
  assert.equal(process.env.MISSION_CONTROL_URL, undefined);

  // Any network attempt during the close fails the test.
  const realFetch = globalThis.fetch;
  let networkCalls = 0;
  globalThis.fetch = (async () => {
    networkCalls += 1;
    throw new Error('no network call is allowed while the board address is unset');
  }) as typeof fetch;

  try {
    const { dir, file } = makeRun(`unset-${path.basename(ROOT)}`, { state: 'done', unitsState: 'done' });
    assert.equal(gate.ledgerSaysDone(dir), true, 'the run ledger says done');

    const taskId = insertTask({ status: 'in_progress', source: 'build_deck' });
    bindRun(taskId, dir);
    addDeliverable(taskId, file);

    // The two gate functions the PATCH route and transition() consume both allow
    // the close on the ledger proof alone — no certificate, no board call.
    const certGate = gate.evaluatePresentationsCompletionGate({
      taskId,
      department: 'presentations',
      currentStatus: 'in_progress',
      targetStatus: 'done',
      storedCert: null,
      providedCert: null,
    });
    assert.equal(certGate.applies, true);
    assert.equal(certGate.ok, true, certGate.error);
    const proofGate = gate.requiresRegisteredProof({
      taskId,
      department: 'presentations',
      source: 'build_deck',
      currentStatus: 'in_progress',
      targetStatus: 'done',
      storedCert: null,
      sopAuthoringForTaskId: null,
    });
    assert.equal(proofGate.applies, true);
    assert.equal(proofGate.ok, true, proofGate.error);
    const regGate = gate.requiresRegisteredCertificate({
      taskId,
      department: 'presentations',
      currentStatus: 'in_progress',
      targetStatus: 'done',
      storedCert: null,
    });
    assert.equal(regGate.applies, true);
    assert.equal(regGate.ok, true, regGate.error);

    // One card sync on the board closes it to done.
    const res = await callBulk({ operation: 'move', taskIds: [taskId], targetStatus: 'done' });
    const body = (await res.json()) as {
      ok: number;
      failed: number;
      results: Array<{ taskId: string; ok: boolean; error?: string }>;
    };
    assert.equal(res.status, 200);
    assert.equal(body.ok, 1, JSON.stringify(body));
    assert.equal(body.failed, 0);
    assert.equal(body.results[0]?.ok, true, body.results[0]?.error);

    const row = queryOne<{ status: string; process_certificate_sha: string | null }>(
      'SELECT status, process_certificate_sha FROM tasks WHERE id = ?',
      [taskId],
    );
    assert.equal(row!.status, 'done');
    assert.equal(row!.process_certificate_sha, null, 'no certificate was invented');
    assert.equal(networkCalls, 0, 'the close never touched the network');
    assert.equal(fs.existsSync(path.join(HOME, '.openclaw')), false, 'no real home folder was touched');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('U32a-AT43: one PATCH sync closes a review card without a certificate; a certificate is recorded when present', async () => {
  // (a) no certificate: closes on the ledger alone.
  const plain = makeRun(`patch-plain-${path.basename(ROOT)}`, { state: 'done', unitsState: 'done' });
  const taskA = insertTask({ status: 'review', source: 'presentation-interview-app' });
  bindRun(taskA, plain.dir);
  addDeliverable(taskA, plain.file);
  const resA = await callPatch(
    taskA,
    { phase_id: 'LEDGER', status: 'done', note: 'Every piece in the run is finished.' },
    'operator@example.test',
  );
  const textA = await resA.text();
  assert.equal(resA.status, 200, `expected 200, got ${resA.status}: ${textA}`);
  const rowA = queryOne<{ status: string; process_certificate_sha: string | null }>(
    'SELECT status, process_certificate_sha FROM tasks WHERE id = ?',
    [taskA],
  );
  assert.equal(rowA!.status, 'done');
  assert.equal(rowA!.process_certificate_sha, null);

  // (b) certificate present: closes AND records it on the card.
  const withCert = makeRun(`patch-cert-${path.basename(ROOT)}`, { state: 'done', unitsState: 'done' });
  const taskB = insertTask({ status: 'review', source: 'presentation-interview-app' });
  bindRun(taskB, withCert.dir);
  addDeliverable(taskB, withCert.file);
  const directB = gate.evaluatePresentationsCompletionGate({
    taskId: taskB,
    department: 'presentations',
    currentStatus: 'review',
    targetStatus: 'done',
    storedCert: null,
    providedCert: CERT,
  });
  assert.equal(directB.ok, true, directB.error);
  assert.equal(directB.persistCert, CERT, 'the gate hands back the present certificate to persist');
  const resB = await callPatch(
    taskB,
    {
      phase_id: 'LEDGER',
      status: 'done',
      note: 'Every piece in the run is finished.',
      process_certificate_sha: CERT,
    },
    'operator@example.test',
  );
  const textB = await resB.text();
  assert.equal(resB.status, 200, `expected 200, got ${resB.status}: ${textB}`);
  const rowB = queryOne<{ status: string; process_certificate_sha: string | null }>(
    'SELECT status, process_certificate_sha FROM tasks WHERE id = ?',
    [taskB],
  );
  assert.equal(rowB!.status, 'done');
  assert.equal(rowB!.process_certificate_sha, CERT, 'the certificate present at close is recorded');
});

test('U32a-AT43/D1: one sync-shaped PATCH closes a build_deck review card; an unfinished ledger does not', async () => {
  // The real producer shape (onboarding cc_board.sync_card -> patch_phase):
  // card created by start_card has source build_deck; the sync PATCHes
  // {phase_id:'LEDGER', status:'done', note} with bearer + HMAC headers only —
  // no CF Access email, no agent id, no certificate, no QC row.
  async function syncPatch(taskId: string): Promise<Response> {
    const rawBody = JSON.stringify({
      phase_id: 'LEDGER',
      status: 'done',
      note: 'Every piece in the run is finished.',
    });
    const req = new NextRequest(`http://localhost/api/tasks/${encodeURIComponent(taskId)}`, {
      method: 'PATCH',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer u32a-sync-test-token',
        'x-webhook-signature': createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex'),
      },
      body: rawBody,
    });
    return PATCH(req, { params: Promise.resolve({ id: taskId }) });
  }

  const done = makeRun(`sync-shaped-${path.basename(ROOT)}`, { state: 'done', unitsState: 'done' });
  const taskId = insertTask({ status: 'review', source: 'build_deck' });
  bindRun(taskId, done.dir);
  addDeliverable(taskId, done.file);
  const qcRows = queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM task_qc_results WHERE task_id = ?', [taskId]);
  assert.equal(qcRows!.n, 0, 'no QC row exists for the sync-shaped card');
  assert.deepEqual(
    persona.requirePersonaConformanceForCompletion(taskId),
    { pass: true, reason: 'external_engine_ledger_done' },
    'a ledger-done build_deck card passes the persona gate without QC row or certificate',
  );

  const res = await syncPatch(taskId);
  const text = await res.text();
  assert.equal(res.status, 200, `expected 200, got ${res.status}: ${text}`);
  const row = queryOne<{ status: string; process_certificate_sha: string | null }>(
    'SELECT status, process_certificate_sha FROM tasks WHERE id = ?',
    [taskId],
  );
  assert.equal(row!.status, 'done');
  assert.equal(row!.process_certificate_sha, null, 'no certificate was needed or invented');

  // The exemption is the ledger, not a blanket build_deck bypass: a unit
  // still started refuses at both the persona gate and the PATCH identity gate.
  const unfinished = makeRun(`sync-unfinished-${path.basename(ROOT)}`, { state: 'done', unitsState: 'started' });
  const blockedId = insertTask({ status: 'review', source: 'build_deck' });
  bindRun(blockedId, unfinished.dir);
  addDeliverable(blockedId, unfinished.file);
  assert.deepEqual(
    persona.requirePersonaConformanceForCompletion(blockedId),
    { pass: false, reason: 'external_engine_qc_evidence_required' },
  );
  const blockedRes = await syncPatch(blockedId);
  assert.equal(blockedRes.status, 403, `expected 403, got ${blockedRes.status}: ${await blockedRes.text()}`);
  const blockedRow = queryOne<{ status: string }>('SELECT status FROM tasks WHERE id = ?', [blockedId]);
  assert.equal(blockedRow!.status, 'review');
});

test('U32a-AT43: an unfinished ledger, a missing unit file or another task\'s run never closes the card', () => {
  // (a) RUN.json says done but a unit is still started -> ledger wins, refuses.
  const started = makeRun(`not-done-${path.basename(ROOT)}`, { state: 'done', unitsState: 'started' });
  const taskA = insertTask({ status: 'review' });
  bindRun(taskA, started.dir);
  assert.equal(gate.ledgerSaysDone(started.dir), false);
  const gateA = gate.evaluatePresentationsCompletionGate({
    taskId: taskA,
    department: 'presentations',
    currentStatus: 'review',
    targetStatus: 'done',
    storedCert: null,
    providedCert: null,
  });
  assert.equal(gateA.applies, true);
  assert.equal(gateA.ok, false);
  assert.equal(gateA.code, 'process_certificate_required');
  const proofA = gate.requiresRegisteredProof({
    taskId: taskA,
    department: 'presentations',
    source: null,
    currentStatus: 'review',
    targetStatus: 'done',
    storedCert: null,
    sopAuthoringForTaskId: null,
  });
  assert.equal(proofA.applies, true);
  assert.equal(proofA.ok, false);

  // (b) units all say done but the file is missing / empty / escapes the folder.
  const missing = makeRun(`missing-${path.basename(ROOT)}`, { unitsState: 'done', unitFile: null });
  assert.equal(gate.ledgerSaysDone(missing.dir), false);
  const escape = makeRun(`escape-${path.basename(ROOT)}`, { unitsState: 'done', unitFile: '../RUN.json' });
  assert.equal(gate.ledgerSaysDone(escape.dir), false);
  const empty = makeRun(`empty-${path.basename(ROOT)}`, { unitsState: 'done', unitFile: 'copy/slide-001.json' });
  fs.writeFileSync(path.join(empty.dir, 'copy', 'slide-001.json'), '');
  assert.equal(gate.ledgerSaysDone(empty.dir), false);

  // (c) RUN.json done with no unit list at all never closes a card (U32a-D2):
  //     no unit record and no finished file on disk means nothing to verify.
  //     The same holds when a ledger file exists but holds no unit line.
  const runOnly = path.join(RUNS_ROOT, `run-only-${path.basename(ROOT)}`);
  fs.mkdirSync(runOnly, { recursive: true });
  fs.writeFileSync(path.join(runOnly, 'RUN.json'), JSON.stringify({ run: 'r', state: 'done' }));
  assert.equal(gate.ledgerSaysDone(runOnly), false);
  const noUnitLines = path.join(RUNS_ROOT, `no-unit-lines-${path.basename(ROOT)}`);
  fs.mkdirSync(noUnitLines, { recursive: true });
  fs.writeFileSync(path.join(noUnitLines, 'RUN.json'), JSON.stringify({ run: 'r', state: 'done' }));
  fs.writeFileSync(path.join(noUnitLines, 'ledger.jsonl'), '{"torn":');
  assert.equal(gate.ledgerSaysDone(noUnitLines), false);

  const failed = makeRun(`ledger-failed-${path.basename(ROOT)}`, {
    writeUnits: false,
    ledgerEvent: 'failed',
  });
  assert.equal(gate.ledgerSaysDone(failed.dir), false);

  // (d) the ledger proof is per task: another task's done run never counts.
  const other = makeRun(`other-task-${path.basename(ROOT)}`, { state: 'done', unitsState: 'done' });
  const owner = insertTask({ status: 'review' });
  bindRun(owner, other.dir);
  const unbound = insertTask({ status: 'review' });
  assert.equal(gate.ledgerDoneForTask(unbound), false);
  const gateOther = gate.evaluatePresentationsCompletionGate({
    taskId: unbound,
    department: 'presentations',
    currentStatus: 'review',
    targetStatus: 'done',
    storedCert: null,
    providedCert: null,
  });
  assert.equal(gateOther.ok, false);
});

test('U32a-AT43: the ledger decides even when RUN.json is not written yet, and the operator run-dir convention works without a binding', () => {
  const dir = path.join(RUNS_ROOT, `state-working-${path.basename(ROOT)}`);
  fs.mkdirSync(path.join(dir, 'copy'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'copy', 'slide-001.json'), '{"slide":1}');
  fs.writeFileSync(path.join(dir, 'RUN.json'), JSON.stringify({ run: 'r', title: 't', state: 'working' }));
  fs.writeFileSync(
    path.join(dir, 'units.json'),
    JSON.stringify({
      run: 'r',
      units: { 'copy/slide-001': { lane: 'deck', state: 'done', file: 'copy/slide-001.json' } },
    }),
  );
  assert.equal(gate.ledgerSaysDone(dir), true, 'the unit ledger says done before RUN.json is updated');

  // Operator convention: pres-operator-<taskId> under the operator run root.
  const taskId = insertTask({ status: 'review' });
  const opDir = path.join(OPERATOR_ROOT, `pres-operator-${taskId}`);
  fs.mkdirSync(path.join(opDir, 'copy'), { recursive: true });
  fs.writeFileSync(path.join(opDir, 'copy', 'slide-001.json'), '{"slide":1}');
  fs.writeFileSync(path.join(opDir, 'RUN.json'), JSON.stringify({ run: 'r', title: 't', state: 'done' }));
  fs.writeFileSync(
    path.join(opDir, 'ledger.jsonl'),
    `${JSON.stringify({ t: 't', lane: 'deck', unit: 'copy/slide-001', event: 'done', file: 'copy/slide-001.json' })}\n`,
  );
  assert.equal(gate.presentationRunDirForTask(taskId), opDir);
  assert.equal(gate.ledgerDoneForTask(taskId), true);
});
