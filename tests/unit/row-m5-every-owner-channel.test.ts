/**
 * ROW-M5 — "The CEO reports to the owner in every channel the owner uses."
 *
 * The audit's concrete gap: the morning report reached ONE channel. The
 * merged WS18 second lane reads `ownerSessionKey` from the build state, and no
 * installer or updater in openclaw-onboarding, blackceo-command-center or
 * 999-setup ever writes it (proved by grep of all three at origin/main: the
 * only writers are this job's reader and this repo's own test fixture), so on
 * a live box `sent` is 1. The owner's real second channel is the My AI CEO
 * surface — `ceo_chat_messages`, the transcript they talk to the CEO in.
 *
 * Proofs:
 *   • a box with a My AI CEO session gets the report there too, same text;
 *   • the newest session the OWNER actually wrote in receives it (older
 *     per-browser sessions are not spammed);
 *   • a transcript with no owner message mints no lane — nothing invented;
 *   • a box with no session sends once, exactly as today.
 *
 * Hermetic: throwaway DB, throwaway workspace and config; every transport send is a stub.
 */
import './_isolated-db';
import './_disable-qc';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CFG_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'rowm5-cfg-'));
fs.mkdirSync(path.join(CFG_ROOT, 'config'), { recursive: true });
fs.writeFileSync(path.join(CFG_ROOT, 'config', 'company-config.json'), JSON.stringify({
  companyName: 'Fixture Co',
  ownerContext: { priority90Days: 'win ten new clients' },
}));
process.chdir(CFG_ROOT);

const WS_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'rowm5-ws-'));
process.env.OPENCLAW_WORKSPACE_ROOT = WS_ROOT;
fs.writeFileSync(path.join(WS_ROOT, '.workforce-build-state.json'), JSON.stringify({ rosterModel: 'core-v1' }));

process.env.TRUST_ENGINE_TIMEZONE = 'America/New_York';
process.env.OPENCLAW_OWNER_CHAT_ID = '555000111'; // a client id, never an operator id
process.env.OPENCLAW_ROOT = '/nonexistent/openclaw-root-for-tests';
delete process.env.OWNER_MORNING_REPORT_TIME;
delete process.env.DISABLE_OWNER_MORNING_REPORT;

type Report = typeof import('../../src/lib/jobs/owner-morning-report');
type Db = typeof import('../../src/lib/db');
let report: Report;
let db: Db;

const at = (day: number) => new Date(`2026-12-${String(day).padStart(2, '0')}T12:50:00Z`);

function sender() {
  const sent: string[] = [];
  const send = (t: { channel: string; address: string }, message: string) => {
    sent.push(message);
    return true;
  };
  return { sent, send };
}

let seq = 0;
function chatRow(sessionId: string, role: string, content: string, createdAt: string): void {
  db.run(
    `INSERT INTO ceo_chat_messages (id, session_id, role, content, kind, created_at)
     VALUES (?, ?, ?, ?, 'message', ?)`,
    [`rowm5-${seq++}`, sessionId, role, content, createdAt],
  );
}

test.before(async () => {
  db = await import('../../src/lib/db');
  report = await import('../../src/lib/jobs/owner-morning-report');
  db.getDb();
});

test('the newest session the owner wrote in gets the report, same text as the chat', async () => {
  chatRow('sess-old', 'user', 'older conversation', '2026-12-01T10:00:00.000Z');
  chatRow('sess-live', 'user', 'what is on the board?', '2026-12-08T10:00:00.000Z');
  // A trust chip on the old one must not make it "the session in use".
  chatRow('sess-old', 'trust', 'ack', '2026-12-08T11:00:00.000Z');

  const { sent, send } = sender();
  const res = await report.runOwnerMorningReport({ now: at(7), send });
  assert.ok(!res.skippedReason, `unexpected skip: ${res.skippedReason}`);
  assert.equal(sent.length, 1, 'the chat channel sent once');
  assert.equal(res.sent, 2, 'the chat and the My AI CEO transcript are two channels');
  assert.equal(res.ceoChatSession, 'sess-live', 'the session the owner is using, not a stale one');

  const mine = db.queryAll<{ content: string }>(
    `SELECT content FROM ceo_chat_messages WHERE session_id = 'sess-live' AND role = 'trust'`,
  );
  assert.equal(mine.length, 1, 'exactly one copy in the owner session');
  assert.equal(mine[0].content, sent[0], 'the transcript holds the same report byte for byte');
  const stale = db.queryAll<{ content: string }>(
    `SELECT content FROM ceo_chat_messages WHERE session_id = 'sess-old' AND role = 'trust' AND content <> 'ack'`,
  );
  assert.equal(stale.length, 0, 'an older per-browser session is never spammed');
});

test('a transcript with no owner message mints no lane', async () => {
  db.run(`DELETE FROM ceo_chat_messages`);
  db.run(`DELETE FROM events WHERE type = ?`, [report.MORNING_REPORT_SENT_EVENT]);
  chatRow('sess-machine', 'trust', 'ack', '2026-12-08T10:00:00.000Z');
  chatRow('sess-machine', 'assistant', 'reply', '2026-12-08T10:00:01.000Z');

  const { sent, send } = sender();
  const res = await report.runOwnerMorningReport({ now: at(8), send });
  assert.equal(res.sent, 1, 'chat only — no owner session is invented');
  assert.equal(res.ceoChatSession ?? null, null);
  assert.equal(sent.length, 1);
});

test('a box with no session at all sends once, exactly as before', async () => {
  db.run(`DELETE FROM ceo_chat_messages`);
  db.run(`DELETE FROM events WHERE type = ?`, [report.MORNING_REPORT_SENT_EVENT]);
  const { sent, send } = sender();
  const res = await report.runOwnerMorningReport({ now: at(9), send });
  assert.equal(res.sent, 1);
  assert.equal(res.ceoChatSession ?? null, null);
  assert.equal(sent.length, 1);
});
