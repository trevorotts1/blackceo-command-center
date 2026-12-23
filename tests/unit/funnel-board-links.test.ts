/**
 * funnel-board-links.test.ts (F55): board links and delivery status, read only.
 * Test names carry the acceptance row they prove. Every event goes through F52's
 * storeFunnelEvent, so the cards are the ones K01 makes and K04 tucks in.
 */
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';
delete process.env.RESCUE_RANGERS_WEBHOOK_URL;
delete process.env.CC_OPERATOR_CHAT_ID;
delete process.env.OPENCLAW_OPERATOR_CHAT_ID;
delete process.env.OPENCLAW_OWNER_CHAT_ID;

import './_isolated-db'; // must stay the first import that can reach the database

import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { getDb, queryAll, queryOne, run } from '../../src/lib/db';
import { createAdCampaign, getAdCampaign } from '../../src/lib/ad-campaigns';
import { listFunnelCards } from '../../src/lib/funnel-board';
import { storeFunnelEvent } from '../../src/lib/funnel-events';
import { recordAlert, recordReportReceipt, registerFunnelRun, type FunnelScope } from '../../src/lib/funnel-runs';
import { funnelBoardProjection, type FunnelBoardProjection } from '../../src/lib/funnel-board-links';

getDb();

const LOCATION = 'loc-1';
const RESULT = 'https://example.com/page';
const nowIso = () => new Date().toISOString();
const at = (minute: number) => `2026-12-22T14:${String(minute).padStart(2, '0')}:00Z`;

type Fields = Record<string, unknown>;
interface World {
  co: string;
  runId: string;
  scope: FunnelScope;
}

function company(): string {
  const id = `co-${randomUUID()}`;
  const now = nowIso();
  run('INSERT INTO companies (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [id, 'Fixture Co', id, now, now]);
  run('UPDATE workspaces SET slug = id WHERE company_id LIKE ?', ['co-%']);
  for (const slug of ['marketing', 'paid-advertisement', 'graphics', 'funnels', 'crm', 'general-task']) {
    run('INSERT INTO workspaces (id, slug, name, company_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [
      `${id}-${slug}`, slug, slug === 'general-task' ? 'General Task' : slug, id, now, now,
    ]);
  }
  return id;
}

function world(co = company(), fields: Fields = {}, runId = `run-${randomUUID()}`): World {
  const scope = { companyId: co, locationId: LOCATION };
  const registered = registerFunnelRun(scope, {
    run_id: runId, request_key: `req-${runId}`, workspace_id: `${co}-marketing`, binding_id: 'binding-1', ...fields,
  });
  assert.equal(registered.ok, true);
  return { co, runId, scope };
}

function event(w: World, fields: Fields): Fields {
  return {
    schema_version: '1.0', event_id: `ev-${randomUUID()}`, client_id: w.co, workspace_id: `${w.co}-marketing`,
    location_id: w.scope.locationId, run_id: w.runId, ...fields,
  };
}

const step = (w: World, minute: number, stage: string, stageState: string, fields: Fields = {}) =>
  event(w, {
    event_type: 'step', step: 'page.design', state: 'now', occurred_at: at(minute), line: `${stage} is ${stageState}`,
    stage, stage_state: stageState, origin: { door: 'chat' }, ...fields,
  });

async function send(w: World, ...events: Fields[]): Promise<void> {
  for (const one of events) {
    const answer = await storeFunnelEvent({ companyId: w.co, locationId: w.scope.locationId, runId: w.runId }, one);
    assert.equal(answer.ok, true, answer.detail);
    assert.notEqual(answer.board?.reason, 'error', 'the board took the event');
  }
}

function read(w: World): FunnelBoardProjection {
  const projection = funnelBoardProjection(w.scope, w.runId);
  assert.ok(projection);
  return projection;
}

function card(p: FunnelBoardProjection, stage: string) {
  const found = p.cards.find((c) => c.stage === stage);
  assert.ok(found, `${stage} card`);
  return found;
}

/** An ad run of eight cards, the first `done` of them finished. */
function adRun(co: string, done = 0): string {
  const jobId = `ad-${randomUUID()}`;
  createAdCampaign({ job_id: jobId, show_name: 'Fixture Show', workspace: `${co}-marketing`, company_id: co });
  getAdCampaign(jobId, { companyId: co }).cards.slice(0, done).forEach((c) => run("UPDATE tasks SET status = 'done' WHERE id = ?", [c.id]));
  return jobId;
}

function insertCard(input: { workspace: string; status?: string; parent?: string | null; source?: string; department?: string }): string {
  const id = randomUUID();
  const now = nowIso();
  run(
    `INSERT INTO tasks (id, title, description, status, priority, workspace_id, department, parent_task_id, source, created_at, updated_at)
     VALUES (?, 'Fixture card', 'fixture', ?, 'medium', ?, ?, ?, ?, ?, ?)`,
    [id, input.status ?? 'in_progress', input.workspace, input.department ?? null, input.parent ?? null, input.source ?? 'funnel', now, now],
  );
  return id;
}

const parentOf = (id: string) => queryOne<{ parent_task_id: string | null }>('SELECT parent_task_id FROM tasks WHERE id = ?', [id])?.parent_task_id;

/** Every table of the database, row by row. */
function snapshot(): string {
  const tables = queryAll<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name");
  return JSON.stringify(tables.map(({ name }) => [name, queryAll(`SELECT * FROM "${name}"`)]));
}
const writes = () => queryOne<{ n: number }>('SELECT total_changes() AS n')!.n;

// ── F55-A1 ──────────────────────────────────────────────────────────────────

test('F55-A1 links stay the same when the engine reconnects and sends everything again', async () => {
  const co = company();
  const jobId = adRun(co);
  const buildId = insertCard({ workspace: `${co}-funnels` });
  const w = world(co, { ad_job_id: jobId, funnel_epic_id: 'epic-1', campaign_run_id: `camp-${randomUUID()}` });
  const events = [
    step(w, 1, 'plan', 'done', { result_ref: RESULT }),
    step(w, 2, 'ads', 'working', { links: { ad_job_id: jobId } }),
    step(w, 3, 'pages', 'working', { links: { build_card_id: buildId } }),
  ];
  await send(w, ...events);
  const before = read(w);
  assert.deepEqual(before.links.ad_job_ids, [jobId]);
  assert.deepEqual(before.links.build_card_ids, [buildId]);
  assert.equal(before.links.funnel_epic_id, 'epic-1');
  assert.equal(before.links.campaign_row_id, `ufa-${w.runId}`);
  assert.notEqual(before.links.campaign_run_id, before.links.funnel_epic_id);

  await send(w, ...events);
  await send(w, ...[...events].reverse());
  assert.deepEqual(read(w), before);
  assert.deepEqual(funnelBoardProjection(w.scope, before.links.campaign_run_id), before, 'both run ids read the same campaign');

  run('DELETE FROM funnel_events WHERE run_id = ?', [w.runId]);
  run('UPDATE funnel_runs SET ad_job_id = NULL WHERE run_id = ?', [w.runId]);
  assert.deepEqual(read(w).links, before.links, 'the links outlive the pruning of old events');
});

test('F55-A1 a named link that is not on the board yet is kept, and a work order is not a page build', async () => {
  const w = world(undefined, { ad_job_id: 'ad-later' });
  await send(w, step(w, 1, 'pages', 'working', { links: { build_card_id: 'build-later' } }));
  insertCard({ workspace: `${w.co}-funnels`, parent: card(read(w), 'pages').card_id, source: 'funnel-work-order' });
  const p = read(w);
  assert.deepEqual(p.links.ad_job_ids, ['ad-later']);
  assert.deepEqual(p.ad_jobs, []);
  assert.deepEqual(p.links.build_card_ids, ['build-later']);
  assert.equal(card(p, 'pages').pieces.total, 1);
});

test('F55-A1 a linked ad job and page build belong to one campaign only', async () => {
  const co = company();
  const jobId = adRun(co, 6);
  const buildId = insertCard({ workspace: `${co}-funnels` });
  const [first, second] = [world(co), world(co)];
  for (const w of [first, second]) {
    await send(w, step(w, 1, 'ads', 'working', { links: { ad_job_id: jobId } }), step(w, 2, 'pages', 'working', { links: { build_card_id: buildId } }));
  }
  const [a, b] = [read(first), read(second)];
  assert.deepEqual(a.ad_jobs.map((j) => [j.ad_job_id, j.total, j.done]), [[jobId, 8, 6]]);
  assert.deepEqual(a.links.build_card_ids, [buildId]);
  assert.deepEqual([b.ad_jobs, b.links.ad_job_ids, b.links.build_card_ids], [[], [], []]);
  assert.equal(card(b, 'ads').pieces.total, 0);
  const owned = (p: FunnelBoardProjection) => p.role_summaries.flatMap((r) => r.card_ids);
  assert.deepEqual(owned(a).filter((id) => owned(b).includes(id)), [], 'no card is owned twice');
});

test('F55-A1 another company or location never reads this run, and its cards never enter', async () => {
  const [mine, theirs] = [company(), company()];
  const foreignJob = adRun(theirs);
  const foreignBuild = insertCard({ workspace: `${theirs}-funnels` });
  const w = world(mine);
  const twin = world(theirs, {}, w.runId);
  await send(w, step(w, 1, 'ads', 'working', { links: { ad_job_id: foreignJob } }), step(w, 2, 'pages', 'working', { links: { build_card_id: foreignBuild } }));
  await send(twin, step(twin, 1, 'plan', 'working'));

  const p = read(w);
  assert.deepEqual([p.ad_jobs, p.links.ad_job_ids, p.links.build_card_ids], [[], [], []]);
  assert.deepEqual(p.cards.map((c) => c.stage), ['main', 'ads', 'pages']);
  const q = read(twin);
  assert.deepEqual(q.cards.map((c) => c.stage), ['main', 'plan']);
  assert.equal(q.links.campaign_row_id, `ufa-${theirs}:${w.runId}`, 'the row id the board really uses');

  assert.equal(funnelBoardProjection({ companyId: company(), locationId: LOCATION }, w.runId), null);
  assert.equal(funnelBoardProjection({ companyId: mine, locationId: 'loc-2' }, w.runId), null);
  assert.equal(funnelBoardProjection(w.scope, 'run-nobody'), null);
  assert.throws(() => funnelBoardProjection({ companyId: mine, locationId: '' }, w.runId), /companyId and locationId/);
});

test('F55-A1 a late event leaves the board behind and the projection repairs it', async () => {
  const w = world();
  await send(w, step(w, 9, 'pages', 'done', { result_ref: RESULT }), step(w, 5, 'pages', 'failed'));
  const p = read(w);
  const pages = card(p, 'pages');
  assert.deepEqual([pages.board_lane, pages.stage_state, pages.stage_state_at, pages.lane, pages.repaired], ['blocked', 'done', at(9), 'done', true]);
  const main = card(p, 'main');
  assert.deepEqual([main.board_lane, main.lane, main.repaired], ['blocked', 'done', true], 'the main card follows its stages');
  assert.equal(listFunnelCards(w.runId, w.co).find((c) => c.stage_slug === 'pages')?.status, 'blocked', 'the board itself is not moved');
});

test('F55-A1 the same events in any order give the same lanes as in order', async () => {
  const lanes = async (order: number[]) => {
    const w = world();
    const events = [
      step(w, 1, 'ads', 'working'),
      step(w, 2, 'ads', 'waiting_on_owner'),
      step(w, 3, 'ads', 'checking'),
      step(w, 4, 'pages', 'working'),
      step(w, 5, 'pages', 'failed'),
    ];
    await send(w, ...order.map((i) => events[i]));
    return read(w).cards.map((c) => [c.stage, c.stage_state, c.lane]);
  };
  const inOrder = await lanes([0, 1, 2, 3, 4]);
  assert.deepEqual(inOrder, [['main', null, 'blocked'], ['ads', 'checking', 'review'], ['pages', 'failed', 'blocked']]);
  for (const order of [[4, 3, 2, 1, 0], [2, 0, 1, 4, 3], [1, 2, 0, 3, 4]]) assert.deepEqual(await lanes(order), inOrder);
});

test('F55-A1 a repair never says more than the board could: unreachable result, cancel, a card moved by hand', async () => {
  const unreachable = world();
  await send(unreachable, step(unreachable, 9, 'pages', 'done', { result_ref: 'missing/page.html' }), step(unreachable, 5, 'pages', 'working'));
  const pages = card(read(unreachable), 'pages');
  assert.deepEqual([pages.stage_state, pages.lane, pages.repaired], ['done', 'in_progress', false]);

  const cancelled = world();
  await send(
    cancelled,
    step(cancelled, 1, 'plan', 'done', { result_ref: RESULT }),
    step(cancelled, 2, 'ads', 'working'),
    step(cancelled, 9, 'plan', 'cancelled'),
    step(cancelled, 5, 'plan', 'working'), // late: the finished Plan card stays done
    step(cancelled, 12, 'ads', 'working'), // after the cancel, and themselves out of order
    step(cancelled, 11, 'ads', 'checking'),
  );
  assert.deepEqual(
    read(cancelled).cards.map((c) => [c.stage, c.lane, c.repaired]),
    [['main', 'archived', false], ['plan', 'done', false], ['ads', 'archived', false]],
  );

  const early = world();
  await send(early, step(early, 9, 'plan', 'cancelled'), step(early, 5, 'ads', 'working'));
  assert.deepEqual(
    read(early).cards.map((c) => [c.stage, c.board_lane, c.lane, c.repaired]),
    [['main', 'in_progress', 'archived', true], ['ads', 'in_progress', 'archived', true]],
    'a cancel that arrived before the cards existed still counts, for every stage',
  );

  const moved = world();
  await send(moved, step(moved, 1, 'ads', 'working'));
  run("UPDATE tasks SET status = 'blocked' WHERE id = ?", [card(read(moved), 'ads').card_id]);
  const ads = card(read(moved), 'ads');
  assert.deepEqual([ads.lane, ads.repaired], ['blocked', false], 'events in order leave the board as the truth');
});

// ── F55-A2 ──────────────────────────────────────────────────────────────────

test('F55-A2 redrawing makes no second campaign, dispatches nothing and notifies nobody', async () => {
  const co = company();
  const jobId = adRun(co, 6);
  const w = world(co, { ad_job_id: jobId });
  await send(
    w,
    step(w, 1, 'ads', 'waiting_on_owner', { links: { ad_job_id: jobId } }),
    step(w, 2, 'pages', 'done', { result_ref: RESULT }),
    event(w, { event_type: 'alert', occurred_at: at(3), body: { alert: alert('slow_page', 'open', 3) } }),
  );
  recordReportReceipt(w.scope, receipt(w, 'report-1', 'unknown'));

  const calls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: unknown) => {
    calls.push(String(url));
    throw new Error('a redraw reached the network');
  }) as typeof fetch;
  const [before, changes, campaigns] = [snapshot(), writes(), queryAll('SELECT id FROM campaigns').length];
  try {
    const first = read(w);
    for (let i = 0; i < 20; i += 1) assert.deepEqual(read(w), first);
    await new Promise((resolve) => setImmediate(resolve));
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(writes() - changes, 0, 'not one row was written');
  assert.equal(snapshot(), before);
  assert.equal(queryAll('SELECT id FROM campaigns').length, campaigns);
  assert.deepEqual(calls, []);
});

// ── F55-A3 ──────────────────────────────────────────────────────────────────

test('F55-A3 the cards and counts are the board\'s own: 8 pieces inside, 6 done', async () => {
  const co = company();
  const jobId = adRun(co, 6);
  const buildId = insertCard({ workspace: `${co}-funnels`, status: 'done' });
  const w = world(co);
  await send(w, step(w, 1, 'ads', 'working', { links: { ad_job_id: jobId } }), step(w, 2, 'pages', 'working', { links: { build_card_id: buildId } }));

  const board = listFunnelCards(w.runId, co);
  const p = read(w);
  assert.deepEqual(p.cards.map((c) => [c.card_id, c.title, c.board_status]), board.map((c) => [c.id, c.title, c.status]));
  const ads = card(p, 'ads');
  assert.deepEqual([ads.pieces.total, ads.pieces.done, ads.pieces.line], [8, 6, '8 pieces inside, 6 done']);
  assert.equal(card(p, 'pages').pieces.line, '1 piece inside, 1 done');
  assert.equal(card(p, 'main').pieces.line, null);
  for (const stage of ['ads', 'pages']) {
    const line = card(p, stage).pieces.line!;
    assert.ok(board.find((c) => c.stage_slug === stage)!.description!.endsWith(`\n${line}`), 'the line the board shows');
  }
  assert.deepEqual(ads.pieces.cards.map((c) => c.card_id).sort(), getAdCampaign(jobId, { companyId: co }).cards.map((c) => c.id).sort());
  assert.ok(ads.pieces.cards.every((c) => parentOf(c.card_id) === ads.card_id));
});

test('F55-A3 a card nobody tucked in stays where it is and is not counted inside', async () => {
  const co = company();
  const jobId = adRun(co);
  const w = world(co, { ad_job_id: jobId });
  await send(w, step(w, 1, 'ads', 'working')); // the run names the job, but no event has, so K04 tucked nothing
  const p = read(w);
  assert.equal(card(p, 'ads').pieces.total, 0);
  assert.equal(p.ad_jobs[0].total, 8, 'the linked job is still shown');
  assert.ok(p.ad_jobs[0].cards.every((c) => c.parent_task_id === null && parentOf(c.card_id) === null));
});

test('F55-A3 the count equals the board\'s even for a piece whose details are not this company\'s to show', async () => {
  const [co, other] = [company(), company()];
  const jobId = adRun(co, 6);
  const w = world(co);
  await send(w, step(w, 1, 'ads', 'working', { links: { ad_job_id: jobId } }));
  const movedAway = card(read(w), 'ads').pieces.cards[0].card_id;
  run('UPDATE tasks SET workspace_id = ? WHERE id = ?', [`${other}-marketing`, movedAway]);
  const { pieces } = card(read(w), 'ads');
  assert.equal(pieces.line, '8 pieces inside, 6 done');
  assert.equal(pieces.cards.length, 7);
  assert.equal(JSON.stringify(read(w)).includes(movedAway), false);
});

// ── The rest of the entry ───────────────────────────────────────────────────

test('F55 an SOP-07 epic and its stage cards are read under their own roles, apart from the campaign\'s', async () => {
  const co = company();
  const epicId = insertCard({ workspace: `${co}-general-task`, department: 'master-orchestrator' });
  const copy = insertCard({ workspace: `${co}-marketing`, department: 'marketing', status: 'done', parent: epicId });
  const design = insertCard({ workspace: `${co}-graphics`, department: 'graphics', parent: epicId });
  const jobId = adRun(co, 6);
  const w = world(co, { funnel_epic_id: epicId });
  await send(w, step(w, 1, 'ads', 'working', { links: { ad_job_id: jobId } }));

  const p = read(w);
  assert.equal(p.sop07?.epic?.card_id, epicId);
  assert.deepEqual(p.sop07?.stage_cards.map((c) => c.card_id).sort(), [copy, design].sort());
  const roles = Object.fromEntries(p.role_summaries.map((r) => [r.role, [r.total, r.done]]));
  assert.deepEqual(roles, {
    'master-orchestrator': [1, 0],
    graphics: [1, 0],
    marketing: [2, 1], // the main campaign card and the SOP-07 copy card
    'paid-advertisement': [9, 6], // the Ads card and the eight cards inside it
  });
  const all = p.role_summaries.flatMap((r) => r.card_ids);
  assert.equal(new Set(all).size, all.length, 'a card counts once');
  for (const r of p.role_summaries) assert.equal(Object.values(r.by_status).reduce((a, b) => a + b, 0), r.total);
});

function receipt(w: World, reportId: string, status: string): Fields {
  return {
    report_id: reportId, revision: 1, run_id: w.runId, period: { start: '2026-12-14', end: '2026-12-20' }, channel: 'email',
    recipient_ref: 'contact-private', delivery_key: `key-${w.runId}-${reportId}`, provider_status: status, text_file: 'reports/one.html',
  };
}

test('F55 an unknown send never shows as delivered', () => {
  const w = world();
  const statuses = ['delivered', 'failed', 'not_sent', 'sent', 'unknown'];
  for (const status of statuses) assert.equal(recordReportReceipt(w.scope, receipt(w, `r-${status}`, status)).ok, true);
  assert.equal(recordReportReceipt(w.scope, receipt(w, 'r-zz', 'sent')).ok, true);
  run("UPDATE funnel_report_receipts SET payload_json = json_set(payload_json, '$.provider_status', 'delivered?') WHERE report_id = 'r-zz' AND run_id = ?", [w.runId]);

  const p = read(w);
  assert.deepEqual(p.delivery_history.map((d) => [d.report_id, d.provider_status, d.delivered]), [
    ['r-delivered', 'delivered', true],
    ['r-failed', 'failed', false],
    ['r-not_sent', 'not_sent', false],
    ['r-sent', 'sent', false],
    ['r-unknown', 'unknown', false],
    ['r-zz', 'unknown', false],
  ]);
  assert.equal(JSON.stringify(p).includes('contact-private'), false, 'the recipient is left out');
});

test('F55 a queued command is pending until a step event answers it', async () => {
  const w = world();
  const other = world(w.co);
  const queue = (runId: string, commandId: string) => {
    const command = { command_id: commandId, run_id: runId, action: 'report.send', inputs: { report_id: 'r1' } };
    run("INSERT INTO events (id, type, message, metadata, created_at) VALUES (?, 'funnel_command', 'queued', ?, ?)", [
      commandId, JSON.stringify({ company_id: w.co, location_id: LOCATION, run_id: runId, command }), nowIso(),
    ]);
    return command;
  };
  const [first, second] = [queue(w.runId, `cmd-1-${w.runId}`), queue(w.runId, `cmd-2-${w.runId}`)];
  queue(other.runId, `cmd-3-${w.runId}`);
  assert.deepEqual(read(w).pending_actions, [first, second]);
  await send(w, step(w, 1, 'plan', 'working', { command_id: first.command_id, command_outcome: 'refused' }));
  assert.deepEqual(read(w).pending_actions, [second]);
});

function alert(kind: string, state: string, minute: number, pageKey: string | null = null): Fields {
  return {
    alert_kind: kind, page_key: pageKey, state, repeat_key: pageKey ? `${kind}:${pageKey}` : kind,
    first_seen_at: at(1), last_seen_at: at(minute), line: `${kind} is ${state}`,
  };
}

test('F55 incidents come from stored alert events and incident rows, the newest state of each', async () => {
  const w = world();
  const told = (minute: number, body: Fields) => event(w, { event_type: 'alert', occurred_at: at(minute), body: { alert: body } });
  await send(
    w,
    told(4, alert('slow_page', 'recovered', 4, 'home')), // recovered arrived before the open it closes
    told(2, alert('slow_page', 'open', 2, 'home')),
    told(5, alert('page_error_spike', 'open', 5, 'home')),
  );
  assert.equal(recordAlert(w.scope, { ...alert('tracking_stopped', 'acknowledged', 6), run_id: w.runId } as never).ok, true);
  assert.equal(recordAlert(w.scope, { ...alert('ad_account_disconnected', 'recovered', 7), run_id: w.runId } as never).ok, true);
  await send(w, told(3, alert('ad_account_disconnected', 'open', 3)));
  assert.deepEqual(read(w).incidents.map((i) => [i.alert_kind, i.state]), [['tracking_stopped', 'acknowledged'], ['page_error_spike', 'open']]);
});

test('F55 the last check and the scheduled time come from the latest check-in, not the last to arrive', async () => {
  const w = world();
  assert.deepEqual([read(w).last_check, read(w).scheduled_time], [null, null]);
  const checkIn = (minute: number, next: string | null) =>
    event(w, { event_type: 'check_in', occurred_at: at(minute), body: { worker: 'worker-1', next_due_at: next } });
  await send(w, checkIn(30, at(45)), checkIn(15, at(30)));
  const p = read(w);
  assert.deepEqual(p.last_check, { worker: 'worker-1', at: at(30), next_due_at: at(45) });
  assert.equal(p.scheduled_time, at(45));
});
