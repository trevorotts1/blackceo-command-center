/**
 * ROW-M3 (M3, ADDENDUM WS18-a(3), second half): recommendations tied to the
 * owner's goals — a box interviewed before the goal keys existed has no goals,
 * so the report asks for them once, the same way names are asked once.
 *
 * Cases:
 *   • a finished-interview box with no goals is asked once, never twice;
 *   • a box that already has goals is never asked;
 *   • an un-interviewed box is never asked;
 *   • the ask is only marked shown after a channel actually delivered.
 *
 * Hermetic: throwaway DB, workspace and config; every send is a stub.
 */
import './_isolated-db';
import './_disable-qc';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const CFG_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'row-m3-goals-cfg-'));
fs.mkdirSync(path.join(CFG_ROOT, 'config'), { recursive: true });
const WS_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'row-m3-goals-ws-'));
process.chdir(CFG_ROOT);

process.env.OPENCLAW_WORKSPACE_ROOT = WS_ROOT;
process.env.TRUST_ENGINE_TIMEZONE = 'America/New_York';
process.env.OPENCLAW_OWNER_CHAT_ID = '555000222';
process.env.OPENCLAW_ROOT = '/nonexistent/openclaw-root-for-tests';
delete process.env.OWNER_MORNING_REPORT_TIME;
delete process.env.DISABLE_OWNER_MORNING_REPORT;

const ASK = /Reply with your top goal/;

function writeConfig(ownerContext: Record<string, string>): void {
  fs.writeFileSync(path.join(CFG_ROOT, 'config', 'company-config.json'), JSON.stringify({
    companyName: 'Fixture Co',
    ownerContext,
  }));
}

function writeBuildState(state: Record<string, unknown>): void {
  fs.writeFileSync(path.join(WS_ROOT, '.workforce-build-state.json'), JSON.stringify(state));
}

type Report = typeof import('../../src/lib/jobs/owner-morning-report');
type Db = typeof import('../../src/lib/db');
let report: Report;
let db: Db;

/** 07:50 Eastern on the given December 2026 day (past the 07:30 default). */
const at = (day: number) => new Date(`2026-12-${String(day).padStart(2, '0')}T12:50:00Z`);

function sender(delivers = true) {
  const sent: string[] = [];
  const send = (_t: { channel: string; address: string }, message: string) => {
    if (delivers) sent.push(message);
    return delivers;
  };
  return { sent, send };
}

test.before(async () => {
  db = await import('../../src/lib/db');
  report = await import('../../src/lib/jobs/owner-morning-report');
  db.getDb();
});

test('a finished-interview box with no goals is asked once, never again', async () => {
  writeConfig({});
  writeBuildState({ interviewComplete: true });
  db.run(`DELETE FROM events WHERE type = ?`, [report.MORNING_REPORT_GOALS_ASKED_EVENT]);

  const first = sender();
  const res = await report.runOwnerMorningReport({ now: at(20), send: first.send });
  assert.equal(res.sent, 1);
  assert.match(first.sent[0], ASK, 'the report asks for the owner goal');

  const second = sender();
  await report.runOwnerMorningReport({ now: at(21), send: second.send });
  assert.equal(second.sent.length, 1);
  assert.doesNotMatch(second.sent[0], ASK, 'the ask is never repeated');
});

test('a box that already has goals is never asked', async () => {
  writeConfig({ priority90Days: 'win ten new clients' });
  writeBuildState({ interviewComplete: true, rosterModel: 'core-v1' });
  db.run(`DELETE FROM events WHERE type = ?`, [report.MORNING_REPORT_GOALS_ASKED_EVENT]);
  const { sent, send } = sender();
  await report.runOwnerMorningReport({ now: at(22), send });
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0], ASK);
  assert.equal(
    db.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM events WHERE type = ?`, [report.MORNING_REPORT_GOALS_ASKED_EVENT])?.n,
    0,
  );
});

test('an un-interviewed box is never asked', async () => {
  writeConfig({});
  writeBuildState({});
  db.run(`DELETE FROM events WHERE type = ?`, [report.MORNING_REPORT_GOALS_ASKED_EVENT]);
  const { sent, send } = sender();
  await report.runOwnerMorningReport({ now: at(23), send });
  assert.equal(sent.length, 1);
  assert.doesNotMatch(sent[0], ASK);
});

test('the ask is marked shown only after a channel delivers', async () => {
  writeConfig({});
  writeBuildState({ interviewComplete: true });
  db.run(`DELETE FROM events WHERE type = ?`, [report.MORNING_REPORT_GOALS_ASKED_EVENT]);

  const refused = sender(false);
  const res = await report.runOwnerMorningReport({ now: at(24), send: refused.send });
  assert.equal(res.sent, 0);
  assert.equal(
    db.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM events WHERE type = ?`, [report.MORNING_REPORT_GOALS_ASKED_EVENT])?.n,
    0,
    'nothing delivered: the ask is not spent',
  );

  const delivered = sender();
  await report.runOwnerMorningReport({ now: at(25), send: delivered.send });
  assert.match(delivered.sent[0], ASK, 'a later delivery carries the ask');
});
