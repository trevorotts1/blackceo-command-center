/**
 * funnel-board-adopt.test.ts (K04): tuck the ad-run and page-build cards inside.
 * Test names carry the acceptance row they prove.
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
import { applyStepEvent, listFunnelCards, type FunnelStepEvent } from '../../src/lib/funnel-board';
import { adoptLinkedCards } from '../../src/lib/funnel-board-adopt';
import { checkSkill75Completion, createAdCampaign, getAdCampaign, resolveCampaignContract } from '../../src/lib/ad-campaigns';

getDb();

const ALL_BOARDS = ['marketing', 'paid-advertisement', 'graphics', 'funnels', 'crm', 'general-task'];
const nowIso = () => new Date().toISOString();
const newRun = () => `run-${randomUUID()}`;

/** A company with one workspace per named department board (K01's fixture shape). */
function company(boards: string[] = ALL_BOARDS): string {
  const id = `co-${randomUUID()}`;
  const now = nowIso();
  run('INSERT INTO companies (id, name, slug, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', [id, 'Fixture Co', id, now, now]);
  run('UPDATE workspaces SET slug = id WHERE company_id LIKE ?', ['co-%']);
  for (const slug of boards) {
    run('INSERT INTO workspaces (id, slug, name, company_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [
      `${id}-${slug}`,
      slug,
      slug === 'general-task' ? 'General Task' : slug,
      id,
      now,
      now,
    ]);
  }
  return id;
}

function stepEvent(companyId: string, runId: string, stage: string, links: Record<string, string>, extra: Partial<FunnelStepEvent> = {}): FunnelStepEvent {
  return {
    event_type: 'step',
    event_id: randomUUID(),
    client_id: companyId,
    workspace_id: `${companyId}-marketing`,
    run_id: runId,
    line: `${stage} step`,
    stage,
    stage_state: 'working',
    origin: { door: 'chat' },
    links,
    ...extra,
  };
}

function adRun(companyId: string, jobId = `ad-${randomUUID()}`): string {
  createAdCampaign({
    job_id: jobId,
    show_name: 'Fixture Show',
    workspace: `${companyId}-marketing`,
    company_id: companyId,
  });
  return jobId;
}

function adCards(companyId: string, jobId: string) {
  return getAdCampaign(jobId, { companyId }).cards;
}

function insertCard(input: { id?: string; workspace: string; title: string; status?: string; parent?: string | null; campaign?: string | null }): string {
  const id = input.id ?? randomUUID();
  const now = nowIso();
  run(
    `INSERT INTO tasks (id, title, description, status, priority, workspace_id, campaign_id, parent_task_id, source, created_at, updated_at)
     VALUES (?, ?, 'fixture card', ?, 'medium', ?, ?, ?, 'funnel', ?, ?)`,
    [id, input.title, input.status ?? 'in_progress', input.workspace, input.campaign ?? null, input.parent ?? null, now, now],
  );
  return id;
}

const stageCard = (runId: string, companyId: string, key: string) => {
  const card = listFunnelCards(runId, companyId).find((c) => c.stage_slug === key);
  assert.ok(card, `${key} stage card exists`);
  return card!;
};

const activities = (cardId: string) =>
  queryAll<{ message: string; metadata: string | null }>(
    'SELECT message, metadata FROM task_activities WHERE task_id = ? ORDER BY created_at, rowid',
    [cardId],
  );

/** The rule MissionQueue's board lanes use: a card with a parent is hidden from the lanes. */
const shownInBoardLanes = (card: { parent_task_id?: string | null; archived_at?: string | null }) =>
  card.parent_task_id == null && card.archived_at == null;

const cardRow = (id: string) => queryOne<Record<string, unknown>>('SELECT * FROM tasks WHERE id = ?', [id])!;

const snapshot = () =>
  JSON.stringify({
    tasks: queryAll('SELECT * FROM tasks ORDER BY id'),
    activities: queryAll('SELECT * FROM task_activities ORDER BY id'),
    taskEvents: queryAll('SELECT * FROM task_events ORDER BY id'),
    events: queryAll('SELECT * FROM events ORDER BY id'),
    deliverables: queryAll('SELECT * FROM task_deliverables ORDER BY id'),
    campaigns: queryAll('SELECT * FROM campaigns ORDER BY id'),
  });

test('K04-A1 ad-run cards are tucked under Ads, hidden from the board lanes, still shown on the ad campaign page and keep their statuses', async () => {
  const co = company();
  const runId = newRun();
  const jobId = adRun(co);

  const before = adCards(co, jobId);
  assert.equal(before.length, 8, 'epic + 7 stage cards of the ad run');
  // Six done, two still open: the stage card's detail should read 8 inside, 6 done.
  const wanted = ['done', 'done', 'done', 'done', 'done', 'done', 'in_progress', 'backlog'];
  before.forEach((c, i) => run('UPDATE tasks SET status = ? WHERE id = ?', [wanted[i], c.id]));
  const statusBefore = new Map(adCards(co, jobId).map((c) => [c.id, c.status]));
  assert.ok(before.every((c) => shownInBoardLanes(c)), 'ad-run cards start in the board lanes');

  // The stored step event names the Skill 48 job id.
  const applied = await applyStepEvent(stepEvent(co, runId, 'ads', { ad_job_id: jobId }));
  assert.equal(applied.applied, true);

  const ads = stageCard(runId, co, 'ads');
  const after = adCards(co, jobId);
  assert.equal(after.length, 8);
  for (const c of after) {
    assert.equal(c.parent_task_id, ads.id, `${c.title} is tucked under the Ads stage card`);
    assert.equal(c.status, statusBefore.get(c.id), `${c.title} keeps its status`);
  }

  // The board lanes hide every card that carries a parent; the stage card stays.
  const laneCards = queryAll<{ id: string; parent_task_id: string | null; archived_at: string | null }>(
    'SELECT id, parent_task_id, archived_at FROM tasks WHERE campaign_id IN (?, ?)',
    [jobId, ads.campaign_id],
  ).filter(shownInBoardLanes);
  assert.ok(after.every((c) => !laneCards.some((l) => l.id === c.id)), 'no ad-run card shows in the lanes');
  assert.ok(laneCards.some((l) => l.id === ads.id), 'the Ads stage card still shows');

  // The ad run's own campaign page reads the same cards by campaign_id.
  const campaignPage = queryAll<{ id: string; status: string; parent_task_id: string | null }>(
    'SELECT id, status, parent_task_id FROM tasks WHERE campaign_id = ? ORDER BY stage_slug',
    [jobId],
  );
  assert.equal(campaignPage.length, 8, 'all ad-run cards still show on the ad campaign');
  for (const c of campaignPage) assert.equal(c.status, statusBefore.get(c.id));

  // The stage card's detail says how many pieces are inside and how many are done.
  assert.match(String(ads.description), /(^|\n)8 pieces inside, 6 done$/);
  assert.deepEqual(activities(ads.id), [], 'a plain attach writes no history line');
});

test('K04-A1 a Skill 6 build card is tucked under the Pages stage card and counted in its detail', async () => {
  const co = company();
  const runId = newRun();
  const buildCardId = insertCard({ workspace: `${co}-funnels`, title: 'Skill 6 page build', status: 'done' });

  const applied = await applyStepEvent(stepEvent(co, runId, 'pages', { build_card_id: buildCardId }));
  assert.equal(applied.applied, true);

  const pages = stageCard(runId, co, 'pages');
  const row = cardRow(buildCardId);
  assert.equal(row.parent_task_id, pages.id);
  assert.equal(row.status, 'done', 'the build card keeps its status');
  assert.equal(shownInBoardLanes({ parent_task_id: row.parent_task_id as string | null, archived_at: row.archived_at as string | null }), false);
  assert.match(String(pages.description), /(^|\n)1 piece inside, 1 done$/);
});

test('K04-A2 a card of another company is left alone and one plain line is written', async () => {
  const [a, b] = [company(), company()];
  const runId = newRun();
  const jobId = adRun(a);
  const cards = adCards(a, jobId);
  const foreign = cards[0];
  run('UPDATE tasks SET workspace_id = ? WHERE id = ?', [`${b}-marketing`, foreign.id]);
  const foreignBefore = JSON.stringify(cardRow(foreign.id));

  const result = await applyStepEvent(stepEvent(a, runId, 'ads', { ad_job_id: jobId }));
  assert.equal(result.applied, true);

  const ads = stageCard(runId, a, 'ads');
  assert.equal(cardRow(foreign.id).parent_task_id, null, 'the foreign card is left alone');
  assert.equal(JSON.stringify(cardRow(foreign.id)), foreignBefore, 'not one field of the foreign card changed');
  for (const c of adCards(a, jobId).slice(1)) assert.equal(c.parent_task_id, ads.id, 'same-company cards are tucked in');

  const written = activities(ads.id);
  assert.equal(written.length, 1, 'one plain line is written');
  assert.match(written[0].message, /another company/i);
  assert.doesNotMatch(written[0].message, /\n/);
  assert.equal(written[0].message.includes(foreign.title), false, 'the foreign card title is not written into this company\'s history');
  assert.match(String(ads.description), /(^|\n)7 pieces inside, 0 done$/, 'the foreign card is not counted inside');
});

test('K04-A2 a Skill 6 card of another company is left alone and one plain line is written', async () => {
  const [a, b] = [company(), company()];
  const runId = newRun();
  const foreignBuildId = insertCard({ workspace: `${b}-funnels`, title: 'Foreign page build' });
  const foreignBefore = JSON.stringify(cardRow(foreignBuildId));

  await applyStepEvent(stepEvent(a, runId, 'pages', { build_card_id: foreignBuildId }));

  const pages = stageCard(runId, a, 'pages');
  assert.equal(cardRow(foreignBuildId).parent_task_id, null);
  assert.equal(JSON.stringify(cardRow(foreignBuildId)), foreignBefore);
  const written = activities(pages.id);
  assert.equal(written.length, 1);
  assert.match(written[0].message, /another company/i);
  assert.equal(written[0].message.includes('Foreign page build'), false, 'the foreign card title is not written into this company\'s history');
  assert.doesNotMatch(String(pages.description), /piece(s)? inside/);
});

test('K04-A2 a card already under another parent is left alone and one plain line is written', async () => {
  const co = company();
  const runId = newRun();
  const otherParent = insertCard({ workspace: `${co}-funnels`, title: 'Another parent card' });
  const buildCardId = insertCard({ workspace: `${co}-funnels`, title: 'Already tucked card', parent: otherParent });
  const before = JSON.stringify(cardRow(buildCardId));

  await applyStepEvent(stepEvent(co, runId, 'pages', { build_card_id: buildCardId }));

  const pages = stageCard(runId, co, 'pages');
  assert.equal(cardRow(buildCardId).parent_task_id, otherParent, 'the existing parent stays');
  assert.equal(JSON.stringify(cardRow(buildCardId)), before);
  const written = activities(pages.id);
  assert.equal(written.length, 1);
  assert.match(written[0].message, /already under another parent/i);
  assert.doesNotMatch(written[0].message, /\n/);
  assert.doesNotMatch(String(pages.description), /piece(s)? inside/);
});

test('K04-A2 an ad run of another company is left alone and one plain line is written', async () => {
  const [a, b] = [company(), company()];
  const runId = newRun();
  const foreignJob = adRun(b);
  const before = JSON.stringify(adCards(b, foreignJob));

  await applyStepEvent(stepEvent(a, runId, 'ads', { ad_job_id: foreignJob }));

  const ads = stageCard(runId, a, 'ads');
  assert.equal(JSON.stringify(adCards(b, foreignJob)), before, 'the other company ad run is untouched');
  const written = activities(ads.id);
  assert.equal(written.length, 1);
  assert.match(written[0].message, /another company/i);
  assert.doesNotMatch(written[0].message, /\n/);
});

test('K04-A3 the ad run completion check gives the same answer before and after the attach', async () => {
  const co = company();
  const runId = newRun();
  const jobId = adRun(co);
  const statuses = ['in_progress', 'done', 'review', 'in_progress', 'backlog', 'backlog', 'backlog', 'backlog'];
  adCards(co, jobId).forEach((c, i) => run('UPDATE tasks SET status = ? WHERE id = ?', [statuses[i], c.id]));

  const answer = () => ({
    contract: resolveCampaignContract(jobId),
    completion: checkSkill75Completion(jobId, { actor: 'ad-run-actor', reviewer: 'ad-run-reviewer' }),
    pageCards: getAdCampaign(jobId, { companyId: co }).cards.map((c) => `${c.id}:${c.status}`),
    budget: checkSkill75Completion(jobId, { actor: 'ad-run-actor', reviewer: 'ad-run-actor' }).ok,
  });

  const before = answer();
  await applyStepEvent(stepEvent(co, runId, 'ads', { ad_job_id: jobId }));
  const after = answer();

  assert.deepEqual(after, before, 'the ad run answers its completion check exactly as before');
  assert.equal(
    getAdCampaign(jobId, { companyId: co }).cards.filter((c) => c.parent_task_id === stageCard(runId, co, 'ads').id).length,
    8,
    'the attach really happened',
  );
});

test('K04-A4 running the attach twice writes nothing the second time', async () => {
  const co = company();
  const runId = newRun();
  const jobId = adRun(co);
  const buildCardId = insertCard({ workspace: `${co}-funnels`, title: 'Page build card' });

  const stored = stepEvent(co, runId, 'ads', { ad_job_id: jobId });
  await applyStepEvent(stored);
  await applyStepEvent(stepEvent(co, runId, 'pages', { build_card_id: buildCardId }));

  const campaignId = String(stageCard(runId, co, 'ads').campaign_id);
  const adsBefore = activities(stageCard(runId, co, 'ads').id);
  const snapshotBefore = snapshot();

  // A replay of the stored event changes nothing (K01's replay marker).
  assert.equal((await applyStepEvent(stored)).reason, 'replay');
  assert.equal(snapshot(), snapshotBefore);

  // Running the attach itself a second time writes nothing at all.
  const second = adoptLinkedCards({ links: { ad_job_id: jobId } }, co, campaignId, '2026-12-23T01:02:03.000Z');
  assert.deepEqual(second, { attached: [], skipped: [] });
  assert.equal(snapshot(), snapshotBefore, 'the second run leaves every table byte for byte the same');
  assert.deepEqual(activities(stageCard(runId, co, 'ads').id), adsBefore);

  // A second pass over an event whose card was left alone writes no second line.
  const [a2, b2] = [company(), company()];
  const run2 = newRun();
  const job2 = adRun(a2);
  const foreign = adCards(a2, job2)[0];
  run('UPDATE tasks SET workspace_id = ? WHERE id = ?', [`${b2}-marketing`, foreign.id]);
  await applyStepEvent(stepEvent(a2, run2, 'ads', { ad_job_id: job2 }));
  const ads2 = stageCard(run2, a2, 'ads');
  const lines = activities(ads2.id);
  const snap2 = snapshot();
  const again = adoptLinkedCards({ links: { ad_job_id: job2 } }, a2, String(ads2.campaign_id), '2026-12-23T02:03:04.000Z');
  assert.deepEqual(again, { attached: [], skipped: [foreign.id] });
  assert.equal(snapshot(), snap2, 'a repeat skip writes nothing');
  assert.deepEqual(activities(ads2.id), lines, 'no second plain line');
});
