/**
 * funnel-board.test.ts (K01): campaign cards on the board. Test names carry the
 * acceptance row they prove.
 */
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';
process.env.INTAKE_ADVANCE_GRACE_SECONDS = '0';
process.env.BACKLOG_REDISPATCH_SWEEP_ENABLED = '1';
process.env.CEO_DELEGATION_SWEEP_ENABLED = '1';
delete process.env.RESCUE_RANGERS_WEBHOOK_URL;
delete process.env.CC_OPERATOR_CHAT_ID;
delete process.env.OPENCLAW_OPERATOR_CHAT_ID;
delete process.env.OPENCLAW_OWNER_CHAT_ID;

import './_isolated-db'; // must stay the first import that can reach the database

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { getDb, queryAll, queryOne, run } from '../../src/lib/db';
import { taskToColumnId } from '../../src/lib/board-projection';
import { ENGINE_OWNED_SOURCES, engineOwnedWaitingLabel, normalizeBoardSource } from '../../src/lib/board-sources';
import { applyStepEvent, cardApprovalId, listFunnelCards, type FunnelStepEvent } from '../../src/lib/funnel-board';
import { runBacklogRedispatchSweep } from '../../src/lib/jobs/backlog-redispatch-sweep';
import { runBoardHygiene } from '../../src/lib/jobs/board-hygiene';
import { runCeoDelegationSweep } from '../../src/lib/jobs/ceo-delegation-sweep';
import { runIntakeAdvanceSweep } from '../../src/lib/jobs/intake-advance-sweep';
import { runQCReviewSweep } from '../../src/lib/jobs/qc-review-sweep';
import { loadOpenFanoutItems, runTrustEngineSweep } from '../../src/lib/jobs/trust-engine';
import { runQCOnReview } from '../../src/lib/qc-scorer';
import { autoDispatchTask } from '../../src/lib/task-dispatcher';
import { LEGAL_TRANSITIONS } from '../../src/lib/task-lifecycle';

getDb();

const files = fs.mkdtempSync(path.join(os.tmpdir(), 'funnel-board-'));
const workspaceFolder = path.join(files, 'workspace');
fs.mkdirSync(workspaceFolder);
fs.writeFileSync(path.join(workspaceFolder, 'plan.html'), '<p>plan</p>');
fs.writeFileSync(path.join(workspaceFolder, 'empty.html'), '');
fs.writeFileSync(path.join(files, 'outside.html'), 'outside');
fs.symlinkSync(path.join(files, 'outside.html'), path.join(workspaceFolder, 'link.html'));
process.env.WORKSPACE_BASE_PATH = workspaceFolder;
test.after(() => fs.rmSync(files, { recursive: true, force: true }));

const ALL_BOARDS = ['marketing', 'paid-advertisement', 'graphics', 'funnels', 'crm', 'general-task'];

/**
 * A company with one workspace per named department board. A slug is unique for
 * the whole box, so the newest company takes the plain ones and an older company
 * is left with its General Task board, as a second company on a real box is.
 */
function company(boards: string[] = ALL_BOARDS): string {
  const id = `co-${randomUUID()}`;
  const now = new Date().toISOString();
  run('INSERT INTO companies (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [id, 'Fixture Co', id, now, now]);
  run('UPDATE workspaces SET slug = id WHERE company_id LIKE ?', ['co-%']);
  for (const slug of boards) {
    run('INSERT INTO workspaces (id, slug, name, company_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [`${id}-${slug}`, slug, slug === 'general-task' ? 'General Task' : slug, id, now, now]);
  }
  return id;
}

function step(companyId: string, runId: string, stage: string | undefined, stageState: string, extra: Partial<FunnelStepEvent> = {}): FunnelStepEvent {
  return {
    event_type: 'step',
    event_id: randomUUID(),
    client_id: companyId,
    workspace_id: `${companyId}-marketing`,
    run_id: runId,
    line: `${stage} is ${stageState}`,
    stage,
    stage_state: stageState,
    origin: { door: 'chat' },
    ...extra,
  };
}

const newRun = () => `run-${randomUUID()}`;
const card = (runId: string, companyId: string, key: string) => {
  const found = listFunnelCards(runId, companyId).find((c) => c.stage_slug === key);
  assert.ok(found, `${key} card exists`);
  return found as typeof found & Record<string, string | null>;
};
const lane = (runId: string, companyId: string, key: string) => taskToColumnId(card(runId, companyId, key));
const history = (cardId: string) => queryAll<{ message: string }>('SELECT message FROM task_activities WHERE task_id = ?', [cardId]).map((r) => r.message);
const results = (cardId: string) => queryAll<{ path: string }>('SELECT path FROM task_deliverables WHERE task_id = ?', [cardId]).map((r) => r.path);
/** Everything the board and its jobs could have written for these cards. */
const trace = (ids: string[]) => {
  const marks = ids.map(() => '?').join(',');
  return JSON.stringify([
    queryAll(`SELECT * FROM tasks WHERE id IN (${marks}) ORDER BY id`, ids),
    queryAll(`SELECT * FROM events WHERE task_id IN (${marks}) ORDER BY id`, ids),
    queryAll(`SELECT * FROM task_events WHERE task_id IN (${marks}) ORDER BY id`, ids),
    queryAll(`SELECT * FROM task_activities WHERE task_id IN (${marks}) ORDER BY id`, ids),
    queryAll(`SELECT * FROM task_deliverables WHERE task_id IN (${marks}) ORDER BY id`, ids),
  ]);
};
const age = (ids: string[], days: number) => {
  const then = new Date(Date.now() - days * 86_400_000).toISOString();
  for (const id of ids) run('UPDATE tasks SET created_at = ?, updated_at = ?, last_progress_at = ? WHERE id = ?', [then, then, then, id]);
};

test('K01-A1 one campaign row, one main card, five stage cards; replays change nothing', async () => {
  const co = company();
  const runId = newRun();
  const events = [
    step(co, runId, 'plan', 'working'),
    step(co, runId, 'plan', 'done', { result_ref: 'plan.html' }),
    step(co, runId, 'ads', 'waiting_on_owner', { approval_id: 'apr-1' }),
    step(co, runId, 'pictures', 'checking'),
    step(co, runId, 'pages', 'failed'),
    step(co, runId, 'follow-up', 'working'),
    step(co, runId, 'ads', 'working'),
  ];
  for (const e of events) assert.equal((await applyStepEvent(e)).applied, true);

  assert.deepEqual(queryAll('SELECT id, company_id FROM campaigns WHERE id = ?', [`ufa-${runId}`]), [{ id: `ufa-${runId}`, company_id: co }]);
  const cards = listFunnelCards(runId, co);
  assert.deepEqual(cards.map((c) => c.stage_slug), ['main', 'plan', 'ads', 'pictures', 'pages', 'follow-up']);
  assert.deepEqual(cards.map((c) => c.department), ['marketing', 'marketing', 'paid-advertisement', 'graphics', 'funnels', 'crm']);
  assert.ok(cards.every((c) => c.source === 'funnel-campaign' && c.workspace_id === `${co}-${c.department}`));

  const before = trace(cards.map((c) => c.id));
  for (const e of [...events].reverse().concat(events)) assert.equal((await applyStepEvent(e)).reason, 'replay');
  assert.equal(listFunnelCards(runId, co).length, 6);
  assert.equal(trace(cards.map((c) => c.id)), before);
});

test('K01-A1 overlapping deliveries are applied one at a time', async () => {
  const co = company();
  const runId = newRun();
  const twice = step(co, runId, 'plan', 'waiting_on_owner');
  const outcomes = await Promise.all([
    applyStepEvent(step(co, runId, 'plan', 'working')),
    applyStepEvent(twice),
    applyStepEvent(twice),
    applyStepEvent(step(co, runId, 'plan', 'done', { result_ref: 'plan.html' })),
  ]);
  assert.deepEqual(outcomes.map((o) => o.applied), [true, true, false, true]);
  assert.equal(listFunnelCards(runId, co).length, 2);
  assert.equal(lane(runId, co, 'plan'), 'done');
});

test('an event with no stage, an unknown stage or no stage state does nothing', async () => {
  const co = company();
  const runId = newRun();
  for (const e of [
    step(co, runId, undefined, 'working'),
    step(co, runId, 'reports', 'working'),
    step(co, runId, 'plan', 'paused'),
    step(co, runId, 'plan', 'working', { event_type: 'card' }),
  ]) assert.deepEqual(await applyStepEvent(e), { applied: false, reason: 'no_stage' });
  assert.deepEqual(listFunnelCards(runId, co), []);
});

test('K01-A2 every stage state reaches its lane from every other, by legal moves only', async () => {
  const co = company();
  const runId = newRun();
  const lanes: Record<string, string> = { working: 'in_progress', checking: 'review', waiting_on_owner: 'blocked', failed: 'blocked', done: 'done' };
  for (const from of Object.keys(lanes)) {
    for (const to of Object.keys(lanes)) {
      for (const state of [from, to]) {
        await applyStepEvent(step(co, runId, 'pages', state, state === 'done' ? { result_ref: 'https://example.com/page' } : {}));
        assert.equal(lane(runId, co, 'pages'), lanes[state], `${from} then ${to}`);
      }
    }
  }
  const moves = queryAll<{ from_status: keyof typeof LEGAL_TRANSITIONS; to_status: never }>(
    'SELECT e.from_status, e.to_status FROM task_events e JOIN tasks t ON t.id = e.task_id WHERE t.source = ?', ['funnel-campaign']);
  assert.ok(moves.length > 20);
  for (const m of moves) assert.ok(LEGAL_TRANSITIONS[m.from_status].has(m.to_status), `${m.from_status} -> ${m.to_status}`);
});

test('the card shows the last line and its door, and unblocking clears the block', async () => {
  const co = company();
  const runId = newRun();
  await applyStepEvent(step(co, runId, 'pages', 'failed', { line: 'The form has no email field' }));
  let pages = card(runId, co, 'pages');
  assert.deepEqual([pages.block_audience, pages.block_reason], ['SYSTEM', 'our side: The form has no email field']);
  assert.match(String(card(runId, co, 'main').description), /Pages: The form has no email field/);

  await applyStepEvent(step(co, runId, 'pages', 'failed', { line: 'Your domain is not connected', approval_id: 'apr-9' }));
  assert.equal(card(runId, co, 'pages').block_audience, 'OWNER');
  assert.equal(cardApprovalId(pages.id), 'apr-9');
  await applyStepEvent(step(co, runId, 'pages', 'failed', { line: 'The upload stopped' }));
  assert.equal(cardApprovalId(pages.id), null, 'an old approval is not offered on a new block');

  await applyStepEvent(step(co, runId, 'pages', 'working', { line: 'Fixed: the form', origin: { door: 'app' } }));
  pages = card(runId, co, 'pages');
  assert.deepEqual([pages.block_audience, pages.block_reason, pages.ask, pages.blocked_on_human], [null, null, null, null]);
  assert.match(String(pages.description), /Fixed: the form\nRun from: the app$/);
  assert.equal(lane(runId, co, 'main'), 'in_progress');
});

test('K01-A3 done without a reachable result stays In Progress with one plain line', async () => {
  for (const ref of [undefined, 'missing.html', 'empty.html', 'link.html', '../outside.html', path.join(files, 'outside.html'), 'http://example.com/a']) {
    const co = company();
    const runId = newRun();
    await applyStepEvent(step(co, runId, 'plan', 'done', { result_ref: ref }));
    const plan = card(runId, co, 'plan');
    assert.equal(lane(runId, co, 'plan'), 'in_progress', String(ref));
    assert.deepEqual(history(plan.id), ['Plan was reported done, but its result could not be opened, so the card stays In Progress.']);
    assert.deepEqual(results(plan.id), []);
  }
});

test('K01-A3 done with a result registers it; the main card is done only when nothing is open', async () => {
  const co = company();
  const runId = newRun();
  await applyStepEvent(step(co, runId, 'plan', 'done', { result_ref: 'plan.html' }));
  assert.equal(lane(runId, co, 'plan'), 'done');
  assert.deepEqual(results(card(runId, co, 'plan').id), [path.join(workspaceFolder, 'plan.html')]);

  await applyStepEvent(step(co, runId, 'ads', 'working'));
  await applyStepEvent(step(co, runId, 'pages', 'done', { result_ref: 'https://example.com/live' }));
  assert.equal(lane(runId, co, 'main'), 'in_progress', 'ads is still working');
  await applyStepEvent(step(co, runId, 'ads', 'done', { result_ref: 'https://example.com/ads' }));
  assert.equal(lane(runId, co, 'main'), 'done');
  assert.deepEqual(results(card(runId, co, 'main').id), ['https://example.com/live']);
});

test('K01-A4 no agent, no requester, and the four jobs neither send nor dispatch', async () => {
  const co = company();
  const runId = newRun();
  await applyStepEvent(step(co, runId, 'plan', 'waiting_on_owner', { approval_id: 'apr-2' }));
  await applyStepEvent(step(co, runId, 'ads', 'checking'));
  await applyStepEvent(step(co, runId, 'pages', 'working'));
  const cards = listFunnelCards(runId, co) as Array<ReturnType<typeof card>>;
  for (const c of cards) {
    assert.deepEqual([c.assigned_agent_id, c.created_by_agent_id, c.requester_chat_id, c.requester_channel, c.requester_session_key], [null, null, null, null, null]);
  }
  // Put cards where each job looks: waiting in backlog, and sitting in review.
  run("UPDATE tasks SET status = 'backlog' WHERE id = ?", [card(runId, co, 'pages').id]);
  run("UPDATE tasks SET status = 'review' WHERE id = ?", [card(runId, co, 'ads').id]);
  // The same waiting card without the funnel source proves the hygiene job is live.
  const control = randomUUID();
  run(
    `INSERT INTO tasks (id, title, status, workspace_id, block_audience, block_needs, created_at, updated_at)
     VALUES (?, 'Ordinary blocked card', 'blocked', ?, 'OWNER', 'an answer', ?, ?)`,
    [control, `${co}-marketing`, new Date().toISOString(), new Date().toISOString()],
  );
  const ids = cards.map((c) => c.id);
  age([...ids, control], 30);

  // The scorer records its skip on a review card once; everything else is silent.
  assert.equal(await runQCOnReview(card(runId, co, 'ads').id), null);
  const before = trace(ids);
  const calls: string[] = [];
  runTrustEngineSweep({ send: (_to, message) => { calls.push(message); return true; }, escalate: (m) => { calls.push(m); } });
  await runIntakeAdvanceSweep({
    route: async (t) => { calls.push(`route ${t.title}`); return null as never; },
    dispatch: async (id) => { calls.push(`dispatch ${id}`); return { status: 'held', reason: 'test' } as never; },
  });
  await runQCReviewSweep();
  await runBoardHygiene();
  assert.deepEqual(calls, []);
  assert.equal(trace(ids), before);
  assert.ok(queryAll('SELECT id FROM events WHERE task_id = ?', [control]).length > 0, 'the hygiene job did act on the ordinary card');
});

test('K01-A5 waiting_on_owner: owner audience, approval stored, no owner question', async () => {
  const co = company();
  const runId = newRun();
  await applyStepEvent(step(co, runId, 'ads', 'waiting_on_owner', { line: 'Is 20 dollars a day right?', approval_id: 'apr-3' }));
  const ads = card(runId, co, 'ads');
  assert.deepEqual(
    [ads.status, ads.block_audience, ads.blocked_on_human, ads.block_reason, ads.ask],
    ['blocked', 'OWNER', 'owner', 'we need something from you: Is 20 dollars a day right?', 'Is 20 dollars a day right?'],
  );
  assert.equal(cardApprovalId(ads.id), 'apr-3');
  assert.equal(lane(runId, co, 'main'), 'blocked');
  assert.equal(queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM owner_questions WHERE task_id LIKE ?', [`ufa-${runId}%`])!.n, 0);
});

test('K01-A4 K01-A5 the report-back job does not pick a waiting funnel card for the owner chat', async () => {
  const co = company();
  const runId = newRun();
  await applyStepEvent(step(co, runId, 'ads', 'waiting_on_owner', { approval_id: 'apr-4' }));
  assert.deepEqual(loadOpenFanoutItems().filter((i) => i.task_id?.startsWith(`ufa-${runId}`)).map((i) => i.task_id), []);
});

test('K01-A4 the done move sends the owner no completion notice for a funnel card', async () => {
  const co = company();
  const runId = newRun();
  const noticeBase = fs.mkdtempSync(path.join(os.tmpdir(), 'funnel-notice-'));
  const savedBase = process.env.OPENCLAW_WORKSPACE_PATH;
  const savedGate = process.env.OWNER_NOTIFY_TELEGRAM_DISABLED;
  process.env.OPENCLAW_WORKSPACE_PATH = noticeBase;
  delete process.env.OWNER_NOTIFY_TELEGRAM_DISABLED;
  try {
    await applyStepEvent(step(co, runId, 'plan', 'done', { result_ref: 'plan.html' }));
    await applyStepEvent(step(co, runId, 'pages', 'done', { result_ref: 'https://example.com/live' }));
    assert.equal(lane(runId, co, 'main'), 'done', 'every stage done with a live page finishes the main card');
    const log = path.join(noticeBase, 'notification-failures.jsonl');
    const lines = fs.existsSync(log) ? fs.readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
    const notices = lines.filter((l) => l.includes('"kind":"owner_undeliverable"') && l.includes(runId));
    assert.deepEqual(notices, [], 'a funnel card must never trigger the owner completion notice');
  } finally {
    if (savedBase === undefined) delete process.env.OPENCLAW_WORKSPACE_PATH;
    else process.env.OPENCLAW_WORKSPACE_PATH = savedBase;
    if (savedGate === undefined) delete process.env.OWNER_NOTIFY_TELEGRAM_DISABLED;
    else process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = savedGate;
    fs.rmSync(noticeBase, { recursive: true, force: true });
  }
});

test('K01-A6 cancelled archives the open cards with a note and leaves finished ones', async () => {
  const co = company();
  const runId = newRun();
  await applyStepEvent(step(co, runId, 'plan', 'done', { result_ref: 'plan.html' }));
  await applyStepEvent(step(co, runId, 'ads', 'waiting_on_owner'));
  const plan = trace([card(runId, co, 'plan').id]);
  await applyStepEvent(step(co, runId, 'ads', 'cancelled', { line: 'Cancelled by Sam' }));

  assert.equal(trace([card(runId, co, 'plan').id]), plan);
  for (const key of ['main', 'ads']) {
    assert.ok(card(runId, co, key).archived_at, `${key} is off the board`);
    assert.ok(history(card(runId, co, key).id).includes('Cancelled by Sam'));
  }
  const late = await applyStepEvent(step(co, runId, 'pages', 'working'));
  assert.equal(late.reason, 'cancelled', 'a late event does not bring the campaign back');
  assert.equal(listFunnelCards(runId, co).length, 3);
});

test('K01-A7 two companies with one run id keep separate rows and cards', async () => {
  const [a, b] = [company(), company()];
  const runId = newRun();
  await applyStepEvent(step(a, runId, 'plan', 'working'));
  await applyStepEvent(step(b, runId, 'plan', 'failed'));
  await applyStepEvent(step(b, runId, 'ads', 'working'));

  assert.equal(queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM campaigns WHERE id LIKE ?', [`ufa-%${runId}`])!.n, 2);
  assert.deepEqual([lane(runId, a, 'plan'), lane(runId, b, 'plan')], ['in_progress', 'blocked']);
  assert.deepEqual([listFunnelCards(runId, a).length, listFunnelCards(runId, b).length], [2, 3]);
  assert.ok(listFunnelCards(runId, a).every((c) => String(c.workspace_id).startsWith(a)));
  assert.deepEqual(listFunnelCards(runId), [], 'an ambiguous run id never mixes companies');
});

test("K01FU1-A3 a campaign in a workspace with no company is filed under the event's company, never 'default'", async () => {
  const workspaceId = `ws-${randomUUID()}`;
  const now = new Date().toISOString();
  run('INSERT INTO workspaces (id, slug, name, company_id, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?)', [workspaceId, workspaceId, 'No company', now, now]);
  const runId = newRun();
  assert.equal((await applyStepEvent(step('acme', runId, 'plan', 'working', { workspace_id: workspaceId }))).applied, true);

  assert.deepEqual(listFunnelCards(runId, 'default'), [], "nothing is filed under 'default'");
  assert.deepEqual(listFunnelCards(runId, 'acme').map((c) => [c.stage_slug, c.company_id]), [['main', 'acme'], ['plan', 'acme']]);
});

test('a missing department board falls back to Marketing, then General', async () => {
  for (const [boards, expected] of [[['marketing', 'general-task'], 'marketing'], [['general-task'], 'general-task']] as const) {
    const co = company([...boards]);
    const runId = newRun();
    await applyStepEvent(step(co, runId, 'pictures', 'working'));
    assert.deepEqual([card(runId, co, 'pictures').department, card(runId, co, 'pictures').workspace_id], [expected, `${co}-${expected}`]);
  }
});

test('K01-A8 every engine-owned list refuses a funnel card', async () => {
  assert.equal(normalizeBoardSource('funnel-campaign'), 'funnel-campaign');
  assert.ok(ENGINE_OWNED_SOURCES.includes('funnel-campaign'));
  assert.match(String(engineOwnedWaitingLabel('funnel-campaign', 'backlog')), /Ultimate Funnel/);

  const co = company();
  const runId = newRun();
  await applyStepEvent(step(co, runId, 'plan', 'working'));
  const id = card(runId, co, 'plan').id;
  const agent = randomUUID();
  run("INSERT INTO agents (id, name, role, is_master, workspace_id, status) VALUES (?, 'Fixture Worker', 'specialist', 0, ?, 'standby')", [agent, `${co}-marketing`]);
  // The state each legacy sweep selects: assigned backlog, returned once by QC.
  // Both write an event for any card they select that is marked as killed.
  run("UPDATE tasks SET status = 'backlog', assigned_agent_id = ?, qc_reroute_attempts = 1, description = 'OWNER KILLED' WHERE id = ?", [agent, id]);
  age([id], 2);
  const before = trace([id]);
  await runBacklogRedispatchSweep();
  await runCeoDelegationSweep();
  assert.equal(trace([id]), before, 'neither legacy sweep selects it');
  run("UPDATE tasks SET description = 'plan' WHERE id = ?", [id]);
  assert.equal((await autoDispatchTask(id, 'k01-test')).status, 'held');
  assert.ok(queryOne("SELECT id FROM events WHERE task_id = ? AND type = 'engine_owned_card_not_dispatched'", [id]), 'held because the engine owns it');
});

test('K01-A9 the switch stops every card write', async () => {
  const co = company();
  const runId = newRun();
  await applyStepEvent(step(co, runId, 'plan', 'working'));
  const ids = listFunnelCards(runId, co).map((c) => c.id);
  const before = trace(ids);
  const later = step(co, runId, 'plan', 'failed');
  process.env.FUNNEL_BOARD_DISABLED = '1';
  try {
    assert.deepEqual(await applyStepEvent(later), { applied: false, reason: 'disabled' });
    assert.deepEqual(await applyStepEvent(step(co, runId, 'ads', 'working')), { applied: false, reason: 'disabled' });
  } finally {
    delete process.env.FUNNEL_BOARD_DISABLED;
  }
  assert.equal(trace(ids), before);
  assert.equal(listFunnelCards(runId, co).length, 2, 'the campaign view still reads');
  assert.equal((await applyStepEvent(later)).applied, true, 'the event was not marked as used');
});

test('F113-A1 the sample shared with the Funnel Studio board strip gives the same stages and lanes', async () => {
  // Byte-identical to funnel-studio apps/web/src/components/board-strip/board-strip-events.sample.json,
  // whose tests/unit/board-strip.test.ts expects the same five lanes and the same checksum.
  const bytes = fs.readFileSync(path.join(__dirname, '../fixtures/board-strip-events.sample.json'));
  assert.equal(
    createHash('sha256').update(bytes).digest('hex'),
    'c281507970bec2adcb80f32ebc73583051e374a0508b37273b003cb545f5e95a',
    "change Funnel Studio's copy of the sample too",
  );
  // The sample names one run file that exists and one (follow-up/missing.html) that does not.
  const planFile = path.join(workspaceFolder, 'runs/company_placeholder/run_demo_1/plan/page-plan.json');
  fs.mkdirSync(path.dirname(planFile), { recursive: true });
  fs.writeFileSync(planFile, '{}');
  const co = company();
  const events = (JSON.parse(bytes.toString('utf8')) as FunnelStepEvent[]).map((e) => ({
    ...e,
    client_id: co, // the board files cards under a real company row
    workspace_id: `${co}-marketing`,
  }));
  for (const e of events) assert.equal((await applyStepEvent(e)).applied, true);
  const runId = String(events[0].run_id);
  const stages = listFunnelCards(runId, co).filter((c) => c.stage_slug !== 'main');
  assert.deepEqual(
    stages.map((c) => [c.stage_slug, c.title, lane(runId, co, c.stage_slug), card(runId, co, c.stage_slug).block_reason?.split(':')[0] ?? null]),
    [
      ['plan', 'Plan', 'done', null],
      ['ads', 'Ads', 'review', null],
      ['pictures', 'Pictures', 'blocked', 'we need something from you'],
      ['pages', 'Pages', 'blocked', 'our side'],
      ['follow-up', 'Follow-up and tracking', 'in_progress', null],
    ],
  );
});
