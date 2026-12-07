/**
 * CORE-17 (decision C6) — TWO plain owner messages per task.
 *
 * The card: "Assigned" and "Started" become one plain line ("Got it. <department>
 * is on it."); "Done" says what was done and where, with no SOP or persona
 * names; all through E1's builder.
 *
 * PROOF (the card's own sentence): one task start to finish sends exactly TWO
 * owner messages; neither contains "SOP", "Persona" or "Role"; both pass E1's
 * checker.
 *
 * HOW THIS PROVES IT — not vacuous:
 *   - a stub `openclaw` records every send as a JSON argv line (a sentinel
 *     file), and PATH is replaced with ONLY the stub while sends are enabled,
 *     so no real gateway is reachable even if a guard regressed;
 *   - a negative control sends once more by hand and shows the counter moves,
 *     so "exactly 2" means the harness counts, not that it is blind;
 *   - a second negative control feeds the PRE-CHANGE "started" body (with SOP,
 *     Persona and Role lines) through E1's checker and shows it fails — so
 *     "both pass the checker" is a real constraint, not an empty assertion.
 *
 * The task is driven through the real sequence (assigned → started → done) on
 * an isolated DB. `./_isolated-db` MUST stay the first import.
 */

import './_isolated-db';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getDb } from '../../src/lib/db';
import {
  notifyOwnerAssigned,
  notifyOwnerStarted,
  notifyOwnerDone,
} from '../../src/lib/owner-reports';
import { checkPlainMessage } from '../../src/lib/plain-message';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-core17-owner-'));
const SENTINEL = path.join(TMP_DIR, 'sends.jsonl');
const SHIM_DIR = path.join(TMP_DIR, 'bin');
fs.mkdirSync(SHIM_DIR, { recursive: true });

// Stub `openclaw`: append its argv as one JSON line. Absolute shebang on the
// running node binary, so it executes with PATH restricted to SHIM_DIR alone.
fs.writeFileSync(
  path.join(SHIM_DIR, 'openclaw'),
  `#!${process.execPath}\n` +
    `require('fs').appendFileSync(${JSON.stringify(SENTINEL)}, JSON.stringify(process.argv.slice(2)) + '\\n');\n`,
  { mode: 0o755 },
);

// Isolate every resolver from the live box: a throwaway workspace, an explicit
// client owner id (never an operator id), sends deliberately enabled.
const WORKSPACE = path.join(TMP_DIR, 'workspace');
fs.mkdirSync(WORKSPACE, { recursive: true });
process.env.OPENCLAW_WORKSPACE_PATH = WORKSPACE;
const CLIENT_ID = '8959124298';

const REAL_PATH = process.env.PATH ?? '';
const SAVED = {
  owner: process.env.OPENCLAW_OWNER_CHAT_ID,
  disabled: process.env.OWNER_NOTIFY_TELEGRAM_DISABLED,
  allow: process.env.OWNER_NOTIFY_ALLOW_SEND_IN_TEST,
};

/** Every send the stub has recorded, as argv arrays (oldest first). */
function recordedSends(): string[][] {
  if (!fs.existsSync(SENTINEL)) return [];
  const out: string[][] = [];
  for (const line of fs.readFileSync(SENTINEL, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as string[]);
    } catch {
      // A concurrent append can be caught mid-line; the next read sees it whole.
    }
  }
  return out;
}

/** The `--message` value out of one `openclaw message send` argv. */
function messageOf(argv: string[]): string {
  const i = argv.indexOf('--message');
  return i === -1 ? '' : (argv[i + 1] ?? '');
}

async function waitForSends(count: number, timeoutMs = 5_000): Promise<string[][]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const sends = recordedSends();
    if (sends.length >= count) return sends;
    if (Date.now() >= deadline) {
      assert.fail(`expected ${count} send(s), saw ${sends.length}`);
    }
    await new Promise((r) => setTimeout(r, 50));
  }
}

const TASK_ID = 'core17-spring-launch';
const AGENT_ID = 'core17-agent';

function seed(): void {
  const db = getDb();
  if (!db.prepare('SELECT id FROM companies WHERE id = ?').get('default')) {
    db.prepare('INSERT INTO companies (id, name, slug) VALUES (?, ?, ?)').run(
      'default',
      'Default Company',
      'default',
    );
  }
  if (!db.prepare('SELECT id FROM workspaces WHERE id = ?').get('core17')) {
    db.prepare(
      'INSERT INTO workspaces (id, name, slug, icon, sort_order) VALUES (?,?,?,?,?)',
    ).run('core17', 'CORE 17 proof', 'core17-proof', '🧪', 990);
  }
  if (!db.prepare('SELECT id FROM agents WHERE id = ?').get(AGENT_ID)) {
    db.prepare(
      'INSERT INTO agents (id, name, role, workspace_id) VALUES (?,?,?,?)',
    ).run(AGENT_ID, 'Marketing helper', 'Senior Marketing Specialist', 'core17');
  }
  db.prepare('DELETE FROM tasks WHERE id = ?').run(TASK_ID);
  db.prepare(
    `INSERT INTO tasks (id, title, status, priority, workspace_id, department,
                        assigned_agent_id, created_at, updated_at)
     VALUES (?, ?, 'assigned', 'medium', 'core17', 'marketing', ?, datetime('now'), datetime('now'))`,
  ).run(TASK_ID, 'Spring launch email', AGENT_ID);
}

function enableSends(): void {
  delete process.env.OWNER_NOTIFY_TELEGRAM_DISABLED;
  process.env.OPENCLAW_OWNER_CHAT_ID = CLIENT_ID;
  process.env.OWNER_NOTIFY_ALLOW_SEND_IN_TEST = '1';
  process.env.PATH = SHIM_DIR; // only the stub is reachable
}

function restoreSends(): void {
  process.env.PATH = REAL_PATH;
  if (SAVED.disabled === undefined) delete process.env.OWNER_NOTIFY_TELEGRAM_DISABLED;
  else process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = SAVED.disabled;
  if (SAVED.allow === undefined) delete process.env.OWNER_NOTIFY_ALLOW_SEND_IN_TEST;
  else process.env.OWNER_NOTIFY_ALLOW_SEND_IN_TEST = SAVED.allow;
  if (SAVED.owner === undefined) delete process.env.OPENCLAW_OWNER_CHAT_ID;
  else process.env.OPENCLAW_OWNER_CHAT_ID = SAVED.owner;
}

seed();

// ─────────────────────────────────────────────────────────────────────────────
// THE PROOF: one task, start to finish, exactly two plain owner messages
// ─────────────────────────────────────────────────────────────────────────────

test('one task start to finish sends exactly two owner messages, both plain', async () => {
  enableSends();
  try {
    // 1. assignment (auto-route / ingest path)
    assert.equal(notifyOwnerAssigned(TASK_ID), true, 'the assignment line is dispatched');
    // 2. start (dispatch path) — must send NOTHING
    assert.equal(notifyOwnerStarted(TASK_ID), false, 'start sends nothing: the assignment line already said so');
    // 3. done (lifecycle path)
    assert.equal(notifyOwnerDone(TASK_ID), true, 'the done line is dispatched');

    const sends = await waitForSends(2);
    assert.equal(sends.length, 2, `exactly two sends, saw ${sends.length}`);

    const messages = sends.map(messageOf);
    for (const m of messages) assert.ok(m.length > 0, 'every recorded send carries a message');

    // The card's own wording check.
    for (const [i, m] of messages.entries()) {
      assert.doesNotMatch(m, /SOP/i, `message ${i + 1} must not name a SOP:\n${m}`);
      assert.doesNotMatch(m, /Persona/i, `message ${i + 1} must not name a persona:\n${m}`);
      assert.doesNotMatch(m, /Role/i, `message ${i + 1} must not name a role:\n${m}`);
      const check = checkPlainMessage(m);
      assert.deepEqual(check.problems, [], `message ${i + 1} must pass E1's checker:\n${m}`);
      assert.equal(check.ok, true);
    }

    // Assigned: one plain line naming the department as a human reads it.
    // Done: what was done, and where — no file path, no web request.
    // The two sends are independent exec-file calls, so ARRIVAL ORDER is not
    // part of the contract; identify each by its content.
    const assigned = messages.find((m) => /is on it\./.test(m));
    const done = messages.find((m) => /" is done\./.test(m));
    assert.ok(assigned, `an assignment line must be among the sends:\n${messages.join('\n---\n')}`);
    assert.ok(done, `a done line must be among the sends:\n${messages.join('\n---\n')}`);
    assert.match(assigned!, /^Got it\. Marketing & Growth is on it\.$/m);
    assert.match(done!, /"Spring launch email" is done\./);
    assert.match(done!, /on your board under Done/);
    // Both end with an action line or the explicit "nothing needed" line.
    for (const m of messages) {
      assert.match(m, /^Nothing for you to do\.$/m);
    }
  } finally {
    restoreSends();
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Negative controls — the harness and the checker both discriminate
// ─────────────────────────────────────────────────────────────────────────────

test('control: the stub really records sends (the count is not blind)', async () => {
  enableSends();
  try {
    const before = recordedSends().length;
    notifyOwnerDone(TASK_ID);
    const after = await waitForSends(before + 1);
    assert.equal(after.length, before + 1, 'a real send moves the counter');
  } finally {
    restoreSends();
  }
});

test('control: the pre-change "started" body FAILS E1\'s checker', () => {
  // Byte-for-byte the shape notifyOwnerStarted used to send (persona + dept +
  // specialist + SOP + role). If the checker passed this, the proof above
  // would be vacuous.
  const legacy = [
    '🚀 *Your task has started.*',
    '',
    '*Task:* Spring launch email',
    '*Department:* Marketing & Growth',
    '*Specialist:* Marketing helper',
    '*Role:* Senior Marketing Specialist',
    '*Persona:* auto-select',
    '*SOP:* Starter SOP',
  ].join('\n');
  const check = checkPlainMessage(legacy);
  assert.equal(check.ok, false, 'the old started body must not pass');
  assert.ok(
    check.problems.some((p) => /banned word: "sop"/i.test(p)),
    `expected the SOP hit, saw: ${check.problems.join(' | ')}`,
  );
});

test('start alone sends nothing at all', async () => {
  enableSends();
  try {
    const before = recordedSends().length;
    for (let i = 0; i < 3; i += 1) assert.equal(notifyOwnerStarted(TASK_ID), false);
    // Give any stray send the same window the positive proof uses.
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(recordedSends().length, before, 'no send may come out of start');
  } finally {
    restoreSends();
  }
});
