/**
 * DEC8 WS18 — the morning report is TRUE, COMPLETE and VISIBLE (ADDENDUM WS18-a).
 *
 * The reviewer's four required proofs, each a case here:
 *   • an unconverted box never shows the naming line; a converted one shows it once;
 *   • the stored text equals the sent text (no 200-character cut);
 *   • goals in `ownerContext` (every key the interview writes) give at least one
 *     recommendation — a goal the old single-key read ignored still reaches the CEO;
 *   • the overview finds the report among 22,000 other events (exact-type read);
 *     and two owner channels each get one copy.
 *
 * Plus the drift guard: the reader's event name and the job's writer name are
 * the same string (they differed on `main`, and the card could never appear).
 *
 * Hermetic: throwaway DB, throwaway workspace and config; every send is a stub.
 */
import './_isolated-db';
import './_disable-qc';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CFG_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dec6-truthful-cfg-'));
fs.mkdirSync(path.join(CFG_ROOT, 'config'), { recursive: true });
const WS_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dec6-truthful-ws-'));
process.chdir(CFG_ROOT);

process.env.OPENCLAW_WORKSPACE_ROOT = WS_ROOT;
process.env.TRUST_ENGINE_TIMEZONE = 'America/New_York';
process.env.OPENCLAW_OWNER_CHAT_ID = '555000111'; // a client id, never an operator id
process.env.OPENCLAW_ROOT = '/nonexistent/openclaw-root-for-tests';
delete process.env.OWNER_MORNING_REPORT_TIME;
delete process.env.DISABLE_OWNER_MORNING_REPORT;

function writeConfig(ownerContext: Record<string, string>): void {
  fs.writeFileSync(path.join(CFG_ROOT, 'config', 'company-config.json'), JSON.stringify({
    companyName: 'Fixture Co',
    ownerContext,
  }));
}

function writeBuildState(state: Record<string, unknown>): void {
  fs.writeFileSync(path.join(WS_ROOT, '.workforce-build-state.json'), JSON.stringify(state));
}

/**
 * M2: the roster the report reads for head names. A "converted" fixture must
 * register at least one `dept-` head, or the naming line's claim ("a leader for
 * each department") is exactly the Dec 8 falsehood this suite guards.
 */
function writeRoster(ids: string[]): void {
  fs.writeFileSync(path.join(WS_ROOT, 'openclaw.json'), JSON.stringify({
    agents: { entries: Object.fromEntries(ids.map((id) => [id, { name: id }])) },
  }));
  process.env.OPENCLAW_ROOT = WS_ROOT;
}

/** The eleven shipped heads with no owner-given names: enough to be true. */
const ELEVEN_HEADS = [
  'dept-leadership-planning', 'dept-marketing-growth', 'dept-sales-partnerships',
  'dept-creative-media', 'dept-technology-automation', 'dept-customer-success',
  'dept-operations-delivery', 'dept-finance-legal', 'dept-quality-reliability',
  'dept-personal-assistance', 'dept-general-task',
];

type Report = typeof import('../../src/lib/jobs/owner-morning-report');
type Db = typeof import('../../src/lib/db');
type Transport = import('../../src/lib/ceo-chat/gateway').ChatTransport;
let report: Report;
let db: Db;

/** 07:50 Eastern on the given December 2026 day (past the 07:30 default). */
const at = (day: number) => new Date(`2026-12-${String(day).padStart(2, '0')}T12:50:00Z`);

function sender() {
  const sent: string[] = [];
  const targets: Array<{ channel: string; address: string }> = [];
  const send = (t: { channel: string; address: string }, message: string) => {
    sent.push(message);
    targets.push(t);
    return true;
  };
  return { sent, targets, send };
}

test.before(async () => {
  db = await import('../../src/lib/db');
  report = await import('../../src/lib/jobs/owner-morning-report');
  db.getDb();
});

test('the reader reads the name the writer writes', async () => {
  const reader = await import('../../src/lib/morning-report');
  assert.equal(reader.MORNING_REPORT_EVENT_TYPE, report.MORNING_REPORT_SENT_EVENT);
});

test('an unconverted box never shows the naming line', async () => {
  writeConfig({ priority90Days: 'win ten new clients' });
  writeBuildState({ interviewComplete: true }); // converted: rosterModel absent
  db.run(`DELETE FROM events WHERE type = ?`, [report.MORNING_REPORT_NAMING_EVENT]);
  const { sent, send } = sender();
  const res = await report.runOwnerMorningReport({ now: at(7), send });
  assert.equal(res.sent, 1);
  assert.doesNotMatch(sent[0], /Want to name them\?/);
  assert.equal(
    db.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM events WHERE type = ?`, [report.MORNING_REPORT_NAMING_EVENT])?.n,
    0,
    'the "shown" mark is written only on a converted box',
  );
});

test('a converted box shows the naming line once, never twice', async () => {
  writeConfig({ priority90Days: 'win ten new clients' });
  writeBuildState({ rosterModel: 'core-v1' });
  writeRoster(ELEVEN_HEADS);
  const first = sender();
  await report.runOwnerMorningReport({ now: at(8), send: first.send });
  assert.match(first.sent[0], /Want to name them\?/);

  const second = sender();
  await report.runOwnerMorningReport({ now: at(9), send: second.send });
  assert.equal(second.sent.length, 1);
  assert.doesNotMatch(second.sent[0], /Want to name them\?/);
});

test('M2: a marker with no registered head never claims "a leader for each department"', async () => {
  // The operator Mac's Dec 8 state exactly: rosterModel core-v1, zero heads.
  writeConfig({ priority90Days: 'win ten new clients' });
  writeBuildState({ rosterModel: 'core-v1' });
  writeRoster([]);
  db.run(`DELETE FROM events WHERE type = ?`, [report.MORNING_REPORT_NAMING_EVENT]);
  const { sent, send } = sender();
  const res = await report.runOwnerMorningReport({ now: at(17), send });
  assert.equal(res.sent, 1);
  assert.doesNotMatch(sent[0], /leader for each department/);
  assert.equal(
    db.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM events WHERE type = ?`, [report.MORNING_REPORT_NAMING_EVENT])?.n,
    0,
    'the shown mark is written only when the claim was true',
  );
});

test('M2: a marker with some but not every head still never claims every department has a leader', async () => {
  // One registered head proves the claim is about EACH department, not any:
  // the printed sentence says "a leader for each department", so a partial
  // roster must suppress it exactly like the empty roster does.
  writeConfig({ priority90Days: 'win ten new clients' });
  writeBuildState({ rosterModel: 'core-v1' });
  writeRoster(['dept-general-task']);
  db.run(`DELETE FROM events WHERE type = ?`, [report.MORNING_REPORT_NAMING_EVENT]);
  const { sent, send } = sender();
  const res = await report.runOwnerMorningReport({ now: at(18), send });
  assert.equal(res.sent, 1);
  assert.doesNotMatch(sent[0], /leader for each department/);
  assert.equal(
    db.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM events WHERE type = ?`, [report.MORNING_REPORT_NAMING_EVENT])?.n,
    0,
    'the shown mark is written only when every shipped head is registered',
  );
});

test('the stored text equals the sent text — no 200-character cut', async () => {
  writeConfig({ priority90Days: 'win ten new clients' });
  writeBuildState({ rosterModel: 'core-v1' });
  const when = new Date('2026-12-11T17:00:00Z').toISOString();
  for (const [i, dept] of ['marketing', 'paid-advertisement', 'social-media', 'communications'].entries()) {
    db.run(
      `INSERT INTO tasks (id, title, status, priority, department, created_at, updated_at, completed_at,
         workspace_id, business_id, requester_chat_id)
       VALUES (?, ?, 'done', 'medium', ?, ?, ?, ?, NULL, NULL, 'fixture-chat')`,
      [`dec6-truth-${i}`, `Card ${i} with a long plain summary sentence for the owner to read`, dept, when, when, when],
    );
  }
  const { sent, send } = sender();
  const res = await report.runOwnerMorningReport({ now: at(12), send });
  assert.equal(res.sent, 1);
  const text = sent[0];
  assert.ok(text.length > 200, `fixture really exceeds 200 chars (${text.length})`);
  // By the local date, not by created_at: every claim in this suite stamps the
  // same real wall-clock second.
  const stored = db.queryOne<{ message: string }>(
    `SELECT message FROM events WHERE type = ? AND json_extract(metadata, '$.local_date') = '2026-12-12' LIMIT 1`,
    [report.MORNING_REPORT_SENT_EVENT],
  );
  assert.equal(stored?.message, text, 'the row carries the whole message');
});

test('every goal key the interview writes reaches the CEO and yields a recommendation', async () => {
  // Only `fiveYearVision` here: the old single-key read (priority90Days) sent
  // the CEO an empty ownerContext and the report had zero recommendations.
  writeConfig({ fiveYearVision: 'open a second location in five years' });
  writeBuildState({ rosterModel: 'core-v1' });
  const transport: Transport = {
    probe: async () => ({ up: true }),
    forward: async function* () {
      yield {
        type: 'token',
        text: '1. goal: open a second location in five years | department: finance-legal | first step: build a one-page savings target',
      } as never;
      yield { type: 'done' } as never;
    },
  };
  const { sent, send } = sender();
  const res = await report.runOwnerMorningReport({ now: at(13), send, recommendationTransport: transport });
  assert.equal(res.sent, 1);
  assert.match(sent[0], /IDEAS FROM YOUR CEO/);
  assert.match(sent[0], /1\. open a second location in five years\./);
});

test('the overview finds the report among 22,000 other events', async () => {
  const reader = await import('../../src/lib/morning-report');
  const { GET } = await import('../../src/app/api/events/route');
  const { NextRequest } = await import('next/server');

  // 9999: "the latest" is deterministic whatever the wall clock says on the
  // day this suite runs (claimDay stamps real time, never the injected date).
  const now = new Date('9999-12-20T12:31:00Z');
  db.run(
    `INSERT INTO events (id, type, message, created_at) VALUES (?, ?, ?, ?)`,
    ['dec6-truth-report', report.MORNING_REPORT_SENT_EVENT, 'Good morning. The whole report.', now.toISOString()],
  );
  // Twenty-two thousand newer rows of ordinary plumbing: a newest-N window of
  // 200 (what the overview asked for on `main`) can never reach the report.
  const stmt = `INSERT INTO events (id, type, message, created_at) VALUES (?, ?, ?, ?)`;
  db.transaction(() => {
    for (let i = 0; i < 22_000; i += 1) {
      db.run(stmt, [`dec6-noise-${i}`, 'agent_heartbeat', 'ping', new Date(now.getTime() + 1000 + i * 1000).toISOString()]);
    }
  });
  const count = db.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM events`)?.n ?? 0;
  assert.ok(count >= 22_001, `fixture really holds the events (${count})`);

  const res = await GET(new NextRequest(
    `http://localhost/api/events?type=${encodeURIComponent(reader.MORNING_REPORT_EVENT_TYPE)}&limit=50`,
  ));
  const rows = (await res.json()) as Array<{ type: string; message: string; created_at: string }>;
  assert.ok(rows.length > 0, 'the exact-type read returns the report');
  assert.ok(rows.every((r) => r.type === reader.MORNING_REPORT_EVENT_TYPE), 'no other type is returned');
  const latest = reader.latestMorningReport(rows);
  assert.equal(latest?.message, 'Good morning. The whole report.');
});

test('two owner channels each get one copy; a box with one channel sends once', async () => {
  writeConfig({ priority90Days: 'win ten new clients' });
  writeBuildState({ rosterModel: 'core-v1', ownerSessionKey: 'agent:main:telegram:direct:555000111' });

  const both = sender();
  await report.runOwnerMorningReport({ now: at(14), send: both.send });
  assert.equal(both.sent.length, 2, 'the chat and the recorded owner session each got one');
  assert.deepEqual(
    both.targets.map((t) => t.channel).sort(),
    ['owner_chat', 'task_session'],
  );
  assert.equal(new Set(both.sent).size, 1, 'both copies are the same report');

  // No recorded session key: exactly one channel, exactly as before.
  writeBuildState({ rosterModel: 'core-v1' });
  const one = sender();
  await report.runOwnerMorningReport({ now: at(15), send: one.send });
  assert.equal(one.sent.length, 1);
  assert.equal(one.targets[0].channel, 'owner_chat');
});
