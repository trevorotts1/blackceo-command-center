/**
 * CORE-18 + CORE-19 joined: runOwnerMorningReport asks the CEO once and puts up
 * to three recommendations BEFORE the action line and the code; the 1200
 * character cap and E1's plain-words check hold; and the report still sends
 * when the CEO step fails, times out or returns nothing.
 *
 * Hermetic: throwaway database and config; the sender and the CEO are stubs.
 */
import './_isolated-db';
import './_disable-qc';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CFG_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'core19-wired-'));
fs.mkdirSync(path.join(CFG_ROOT, 'config'), { recursive: true });
fs.writeFileSync(path.join(CFG_ROOT, 'config', 'company-config.json'), JSON.stringify({
  companyName: 'Fixture Co',
  agentNames: { marketing: 'Tom' },
  ownerContext: { priority90Days: 'win ten new clients' },
}));
process.chdir(CFG_ROOT);
// DEC8 WS18: the naming line is gated on the box's build state, resolved from
// the workspace dir — point it at a throwaway dir so this suite never reads the
// real box's state (hermetic, as every other CORE-18/19 suite is).
process.env.OPENCLAW_WORKSPACE_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'core19-wired-ws-'));
process.env.TRUST_ENGINE_TIMEZONE = 'America/New_York';
process.env.OPENCLAW_OWNER_CHAT_ID = '555000111';
process.env.OPENCLAW_ROOT = '/nonexistent/openclaw-root-for-tests';
delete process.env.OWNER_MORNING_REPORT_TIME;
delete process.env.DISABLE_OWNER_MORNING_REPORT;
process.env.DISABLE_QC_AUTO_SCORER = '1';

type Report = typeof import('../../src/lib/jobs/owner-morning-report');
type Db = typeof import('../../src/lib/db');
type Transport = import('../../src/lib/ceo-chat/gateway').ChatTransport;
let report: Report;
let db: Db;

const DAYS = [
  new Date('2026-12-07T12:50:00Z'),
  new Date('2026-12-08T12:50:00Z'),
  new Date('2026-12-09T12:50:00Z'),
  new Date('2026-12-10T12:50:00Z'),
];

function sender() {
  const sent: string[] = [];
  return { sent, send: (_t: { channel: string; address: string }, m: string) => { sent.push(m); return true; } };
}

function ceoSays(text: string): Transport {
  return {
    probe: async () => ({ up: true }),
    forward: async function* () {
      yield { type: 'token', text } as never;
      yield { type: 'done' } as never;
    },
  };
}

const ANSWER = [
  '1. goal: win ten new clients | department: Sales | first step: call last month\'s leads',
  '2. goal: win ten new clients | department: Marketing | first step: send one offer email',
  '3. goal: win ten new clients | department: Customer Success | first step: ask for two referrals',
  '4. goal: win ten new clients | department: Finance | first step: this fourth line is dropped',
].join('\n');

function seedWorking(id: string): void {
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO tasks (id, title, status, priority, department, created_at, updated_at, workspace_id, business_id)
     VALUES (?, ?, 'in_progress', 'medium', 'marketing', ?, ?, NULL, NULL)`,
    [id, `Card ${id}`, now, now],
  );
}

test('setup', async () => {
  db = await import('../../src/lib/db');
  report = await import('../../src/lib/jobs/owner-morning-report');
});

test('up to three recommendations ride before the action line and the code, inside the cap and E1', async () => {
  seedWorking('c19-work');
  const { sent, send } = sender();
  const res = await report.runOwnerMorningReport({ now: DAYS[0], send, recommendationTransport: ceoSays(ANSWER) });
  assert.equal(res.sent, 1);
  const text = sent[0];
  const found = [1, 2, 3].filter((n) => new RegExp(`^${n}\\. win ten new clients`, 'm').test(text));
  assert.deepEqual(found, [1, 2, 3], 'three recommendations are in the report');
  assert.equal(/fourth line is dropped/.test(text), false, 'a fourth is never shown');
  const lines = text.trimEnd().split('\n');
  assert.equal(lines[lines.length - 1], 'Code: MORNING');
  const idea = text.indexOf('call last month');
  const action = text.indexOf('Best next step:');
  assert.ok(idea > -1 && action > -1 && idea < action, 'recommendations come before the action line');
  assert.ok(text.length <= 1200, `cap holds (${text.length})`);
  assert.equal(res.plainCheck?.ok, true, String(res.plainCheck?.problems));
});

test('a failing CEO step still sends the facts-only report', async () => {
  const { sent, send } = sender();
  const broken: Transport = {
    probe: async () => ({ up: true }),
    forward: async function* () { throw new Error('gateway exploded'); },
  };
  const res = await report.runOwnerMorningReport({ now: DAYS[1], send, recommendationTransport: broken });
  assert.equal(res.sent, 1);
  assert.equal(/IDEAS FROM YOUR CEO/.test(sent[0]), false);
  assert.match(sent[0], /Code: MORNING\n?$/);
});

test('a CEO answer with no usable line, or a gateway-down frame, sends the report without the block', async () => {
  for (const [i, transport] of [
    ceoSays('I have no ideas today.'),
    { probe: async () => ({ up: false }), forward: async function* () { yield { type: 'gateway_down' } as never; } } as Transport,
  ].entries()) {
    const { sent, send } = sender();
    const res = await report.runOwnerMorningReport({ now: DAYS[2 + i], send, recommendationTransport: transport });
    assert.equal(res.sent, 1);
    assert.equal(/IDEAS FROM YOUR CEO/.test(sent[0]), false);
    assert.ok(sent[0].length <= 1200);
  }
});

test('recommendations too long for the 1200 cap are dropped whole; the action line and code stay intact', async () => {
  const long = (n: number) => `${n}. goal: win ten new clients | department: Sales | first step: ` +
    'call every lead from the last three months and ask each one for a short meeting this week '.repeat(4).trim();
  const { sent, send } = sender();
  const res = await report.runOwnerMorningReport({
    now: new Date('2026-12-11T12:50:00Z'),
    send,
    recommendationTransport: ceoSays([long(1), long(2), long(3)].join('\n')),
  });
  assert.equal(res.sent, 1);
  const text = sent[0];
  assert.equal(/IDEAS FROM YOUR CEO/.test(text), false, 'no recommendations block');
  assert.ok(text.includes('Best next step:'), 'the action line is intact');
  const lines = text.trimEnd().split('\n');
  assert.equal(lines[lines.length - 1], 'Code: MORNING');
  assert.ok(text.length <= 1200, `cap holds (${text.length})`);
});
