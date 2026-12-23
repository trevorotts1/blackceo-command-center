/**
 * Skill 71 runs: the fifteen-stage list, and the look (`visual-check`) on the
 * run panel and on the run's board card.
 *
 * Runner: node --import tsx --test tests/unit/skill71-runs-stage-list.test.ts
 */
import './_isolated-db';

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { JSDOM } from 'jsdom';
import { NextRequest } from 'next/server';
import { GET } from '../../src/app/api/skill-runs/route';
import { queryAll, queryOne, run } from '../../src/lib/db';
import { INGEST_PROVENANCE_HEADER } from '../../src/lib/routing/catch-all-policy';
import {
  SKILL71_STAGE_ORDER,
  getSkill71Run,
  ingestSkill71Event,
  listSkill71Runs,
  validateSkill71Event,
  type Skill71Event,
} from '../../src/lib/skill71-runs';
import { LEGAL_TRANSITIONS, artifactDir, transition } from '../../src/lib/task-lifecycle';

const FIXTURES = path.resolve(__dirname, '..', 'fixtures', 'skill71-runs');

function events(file: string): Skill71Event[] {
  return fs.readFileSync(path.join(FIXTURES, file), 'utf-8').split('\n').filter(Boolean).map((line) => {
    const result = validateSkill71Event(JSON.parse(line));
    assert.ok(result.ok, `${file}: ${result.ok ? '' : result.errors.join('; ')}`);
    return result.event;
  });
}

const ingest = (list: Skill71Event[]) =>
  list.map((event) => ingestSkill71Event(event, { source: 'file:test' }).status);

const lookEvents = (page: string) => {
  const all = events('look.jsonl');
  const id = all.find((e) => e.page_name === page)!.run_id;
  return all.filter((e) => e.run_id === id);
};

const lookOf = (runId: string) => listSkill71Runs().runs.find((r) => r.run_id === runId)!.look;

/** The same events as another run: new ids and page name, optionally another folder. */
function asRun(list: Skill71Event[], n: number, extra: Partial<Skill71Event> = {}): Skill71Event[] {
  const id = (s: string) => `${String(n).padStart(8, '0')}${s.slice(8)}`;
  return list.map((e) => ({
    ...e, ...extra, event_id: id(e.event_id), run_id: id(e.run_id), page_name: e.page_name && `Copy ${n}`,
  }));
}

function card(id: string, workspaceId: string, description: string, status = 'in_progress') {
  run(
    `INSERT INTO tasks (id, title, description, status, workspace_id) VALUES (?, 'Build the page', ?, ?, ?)`,
    [id, description, status, workspaceId],
  );
}
const statusOf = (id: string) => queryOne<{ status: string }>('SELECT status FROM tasks WHERE id = ?', [id])!.status;
/** The description POST /api/tasks/ingest writes for source_ref = the run id. */
const withRef = (runId: string) => `Build it.\n\n${INGEST_PROVENANCE_HEADER}\nSource: agent\nRef: ${runId}`;

test.before(() => {
  for (const slug of ['client-a', 'client-b']) {
    run(`INSERT INTO companies (id, name, slug) VALUES (?, ?, ?)`, [`co-${slug}`, slug, slug]);
    run(`INSERT INTO workspaces (id, name, slug, company_id) VALUES (?, ?, ?, ?)`,
      [`ws-${slug}`, slug, `ws-${slug}`, `co-${slug}`]);
  }
});

test('D18-A2: the stage list equals stage_order in the Skill 71 stage contract', () => {
  const contract = process.env.CC_SKILL71_STAGE_CONTRACT_PATH ?? path.join(FIXTURES, 'stage-contract.json');
  assert.deepEqual([...SKILL71_STAGE_ORDER], JSON.parse(fs.readFileSync(contract, 'utf-8')).stage_order);
  assert.equal(SKILL71_STAGE_ORDER.length, 15);
});

test('D18-A3: the five fixture runs import as before, with a total of fifteen', () => {
  const lines = [...events('client-a/runs.jsonl'), ...events('client-b/runs.jsonl'), ...events('pushed-hostinger.jsonl')];
  const first = ingest(lines);
  assert.equal(first.length, 37);
  assert.equal(first.filter((s) => s === 'duplicate').length, 1);

  const seen = () => listSkill71Runs().runs.map((r) => [
    r.page_name, r.client_slug, r.overall, r.review_flag, r.blocked_stage,
    r.stages_closed, r.stages_total, r.cost_by_provider, r.look,
  ]).sort();
  const expected = [
    ['Blocked Page', 'client-a', 'incomplete', null, 'image-generation-qc', 7, 15, {}, null],
    ['Client B Page', 'client-b', 'incomplete', 'UNKNOWN', null, 1, 15, {}, null],
    ['Complete Page', 'client-a', 'complete', null, null, 13, 15, { kie: 42 }, null],
    ['Pushed Page', 'client-c', 'incomplete', null, null, 2, 15, {}, null],
    ['Test Page', 'client-a', 'test-run', 'SELF-REVIEWED', null, 3, 15, {}, null],
  ];
  assert.deepEqual(seen(), expected);
  assert.ok(ingest(lines).every((s) => s === 'duplicate'), 'a second import inserts nothing');
  assert.deepEqual(seen(), expected);
});

test('D18-A1: a stage_closed event for design-board is accepted and shows in its place', () => {
  const list = lookEvents('Passed Look Page');
  assert.ok(list.some((e) => e.event_type === 'stage_closed' && e.stage === 'design-board'));
  ingest(list);
  const { stages } = getSkill71Run(list[0].run_id)!;
  assert.equal(stages.find((s) => s.stage === 'design-board')!.status, 'closed');
  assert.deepEqual(
    stages.slice(8, 11).map((s) => s.stage),
    ['image-map-upload', 'design-board', 'final-mockups'],
  );
});

test('the look reads passed, round 2 of 3 or blocked from the item events', () => {
  assert.equal(lookOf(lookEvents('Passed Look Page')[0].run_id)?.label, 'Look: passed');

  const second = lookEvents('Second Round Page');
  ingest(second);
  assert.equal(lookOf(second[0].run_id)?.label, 'Look: round 2 of 3');

  // Late delivery: the pass arrives first, then the three older failed rounds.
  const [init, ...fails] = asRun(lookEvents('Blocked Look Page'), 1);
  const { failures: _failures, blocked_at: _blockedAt, ...item } = fails[2];
  const pass: Skill71Event = {
    ...item, event_id: init.run_id, event_type: 'item_closed',
    emitted_at: '2026-12-22T12:00:00Z', closed_at: '2026-12-22T12:00:00Z',
  };
  card('late', 'ws-client-a', withRef(init.run_id));
  ingest([init, pass, ...fails]);
  assert.equal(lookOf(init.run_id)?.label, 'Look: passed');
  assert.equal(statusOf('late'), 'in_progress');

  // A pass on one stage does not hide a later look on the next one.
  ingest([{ ...fails[0], event_id: fails[0].run_id.replace(/^./, 'f'), stage: 'ghl-install-test', emitted_at: '2026-12-22T13:00:00Z' }]);
  assert.equal(lookOf(init.run_id)?.label, 'Look: round 2 of 3');
});

test('D18-A4: the third failed round puts the linked board card in the existing blocked status', async () => {
  const list = lookEvents('Blocked Look Page');
  const runId = list[0].run_id;
  card('linked', 'ws-client-a', withRef(runId));
  card('other-client', 'ws-client-b', withRef(runId));
  card('unrelated', 'ws-client-a', 'Build another page.');
  card('finished', 'ws-client-a', withRef(runId), 'done');

  ingest(list.slice(0, 3));
  assert.equal(lookOf(runId)?.label, 'Look: round 3 of 3');
  assert.equal(statusOf('linked'), 'in_progress');

  ingest(list.slice(3)); // no await: the file importer exits right after its last line
  assert.equal(lookOf(runId)?.label, 'Look: blocked');
  assert.equal(statusOf('linked'), 'blocked');
  assert.deepEqual(
    ['other-client', 'unrelated', 'finished'].map(statusOf),
    ['in_progress', 'in_progress', 'done'],
  );

  const blocked = queryOne<Record<string, string | null>>(`SELECT * FROM tasks WHERE id = 'linked'`)!;
  assert.deepEqual(JSON.parse(blocked.block_gaps!), list[3].failures);
  assert.equal(blocked.block_audience, 'SYSTEM', 'our side, never the client');
  assert.ok(blocked.block_reason && blocked.ask && blocked.blocked_notice_sent_at);
  assert.equal(queryAll(`SELECT id FROM task_block_events WHERE task_id = 'linked'`).length, 1);

  // A replay after a person resumed the card does not block it again.
  await transition('linked', 'in_progress', { operatorOverride: true });
  assert.ok(ingest(list).every((s) => s === 'duplicate'));
  assert.equal(statusOf('linked'), 'in_progress');

  // No new status: the board still knows its ten.
  assert.deepEqual(Object.keys(LEGAL_TRANSITIONS).sort(), [
    'assigned', 'backlog', 'blocked', 'done', 'in_progress', 'inbox', 'pending_dispatch', 'planning', 'review', 'testing',
  ]);
});

test('D18-A4: a run inside the folder a card was dispatched with is linked to that card', () => {
  card('dispatched', 'ws-client-a', 'Build the page.');
  const list = asRun(lookEvents('Blocked Look Page'), 2, { run_dir: `${artifactDir('dispatched')}/page-run` });
  // Another client's token cannot move the card.
  const [first, ...rest] = list;
  ingest([first]);
  for (const event of rest) ingestSkill71Event(event, { source: 'http:client-b', client_slug: 'client-b' });
  assert.equal(statusOf('dispatched'), 'in_progress');

  ingest([{ ...rest[2], event_id: first.run_id, emitted_at: '2026-12-22T12:00:00Z' }]);
  assert.equal(statusOf('dispatched'), 'blocked');
});

test('D18-A4: the panel shows the look, and a blocked look with the lines still failing', async () => {
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/' });
  const g = globalThis as unknown as Record<string, unknown>;
  g.window = dom.window;
  g.document = dom.window.document;
  // react-dom reads it on load. Node has its own from 21 on; GitHub's Node 20 has none.
  Object.defineProperty(g, 'navigator', { value: dom.window.navigator, configurable: true });
  g.IS_REACT_ACT_ENVIRONMENT = true;
  const realFetch = globalThis.fetch;
  // The panel reads the real route over this test's database.
  g.fetch = (url: string) => GET(new NextRequest(new URL(url, 'http://localhost')));

  const React = await import('react');
  const { createRoot } = await import('react-dom/client');
  const { SkillRunsPanel } = await import('../../src/components/skill-runs/SkillRunsPanel');
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
  const root = createRoot(dom.window.document.body);
  try {
    await React.act(async () => {
      root.render(React.createElement(SkillRunsPanel));
      await settle();
    });
    const row = (page: string) => [...dom.window.document.querySelectorAll('button')]
      .find((b) => b.textContent!.includes(page))!;
    assert.match(row('Passed Look Page').textContent!, /1\/15 stages closed.*Look: passed/);
    assert.match(row('Second Round Page').textContent!, /Look: round 2 of 3/);
    assert.match(row('Blocked Look Page').textContent!, /Look: blocked/);
    assert.doesNotMatch(row('Complete Page').textContent!, /Look:/);

    const lines = lookEvents('Blocked Look Page')[3].failures!;
    assert.ok(!dom.window.document.body.textContent!.includes(lines[0]));
    await React.act(async () => {
      row('Blocked Look Page').click();
      await settle();
    });
    assert.ok(dom.window.document.body.textContent!.includes(lines[0]));
    assert.ok(dom.window.document.body.textContent!.includes('design-board'));
  } finally {
    await React.act(async () => root.unmount());
    g.fetch = realFetch;
  }
});
