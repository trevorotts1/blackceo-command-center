import './_isolated-db';
import assert from 'node:assert/strict';
import test from 'node:test';
import { getDb } from '../../src/lib/db';
import {setup} from '../../src/lib/ad-to-text/store';
import { projectAdToText, type AdToTextBoardEvent } from '../../src/lib/ad-to-text/board';
import { normalizeBoardSource, isEngineOwnedBoardSource } from '../../src/lib/board-sources';
import { shouldShowAdToTextEntry } from '../../src/lib/nav-gating';

const event: AdToTextBoardEvent = {
  companyId: 'ats-fixture-a',
  locationId: 'ats-location-a',
  workspaceId: 'ats-fixture-a-marketing',
  campaignId: 'fixture-campaign',
  revision: 1,
  runId: 'fixture-run',
  name: 'Community Workshop',
  status: 'Building',
  stages: { page: 'running' },
};

const db = getDb();
function project(event:AdToTextBoardEvent){
  const job={...event,answers:{offer:event.name}};
  db.prepare('UPDATE ats_run SET job=?,status=?,stages=? WHERE id=? AND campaign=?')
    .run(JSON.stringify(job),event.status,JSON.stringify(event.stages),event.runId,event.campaignId);
  projectAdToText(db,event);
}
test.before(() => {
  setup(db);
  for (const suffix of ['a', 'b']) {
    const company = 'ats-fixture-' + suffix;
    const workspace = company + '-marketing';
    db.prepare('INSERT INTO companies (id, name, slug) VALUES (?, ?, ?)').run(company, company, company);
    db.prepare('INSERT INTO workspaces (id, name, slug, company_id) VALUES (?, ?, ?, ?)')
      .run(workspace, 'Marketing', workspace, company);
    const id=suffix==='a'?event.campaignId:'fixture-campaign-b';
    const run=suffix==='a'?event.runId:'fixture-run-b';
    db.prepare("INSERT INTO ats_campaign VALUES(?,?,?,?, 'ABCD',1,0,'{}','Building',?,NULL,0)")
      .run(id,company,'ats-location-'+suffix,workspace,run);
    db.prepare("INSERT INTO ats_run(id,campaign,revision,status,job,stages,updated) VALUES(?,?,1,'Building','{}','{}',0)")
      .run(run,id);
  }
});

function cards(company = event.companyId) {
  return db.prepare(`
    SELECT t.id, t.stage_slug, t.status, t.parent_task_id, t.archived_at, t.description, t.result_location
    FROM tasks t JOIN campaigns c ON c.id = t.campaign_id
    WHERE c.company_id = ? AND t.source = 'ad-to-text-system'
    ORDER BY t.stage_slug
  `).all(company) as {
    id: string;
    stage_slug: string;
    status: string;
    parent_task_id: string | null;
    archived_at: string | null;
    description: string;
    result_location: string;
  }[];
}

test('drafts produce no tasks and replays keep one parent, seven children and one initial event per card', () => {
  project({ ...event, status: 'Draft' });
  project(event);
  project(event);
  const rows = cards();
  assert.equal(rows.length, 8);
  const parent = rows.find(row => row.stage_slug === 'epic')!;
  const page = rows.find(row => row.stage_slug === 'page')!;
  assert.equal(page.parent_task_id, parent.id);
  assert.equal(page.status, 'in_progress');
  assert.equal(page.result_location, '/ad-to-text?campaignId=fixture-campaign&stage=page&revision=1');
  const count = db.prepare('SELECT COUNT(*) AS total FROM task_events WHERE actor = ?')
    .get('ad-to-text-system') as { total: number };
  assert.equal(count.total, 8);
});

test('two companies yield disjoint projections, and mixed location or workspace writes fail', () => {
  assert.throws(()=>projectAdToText(db,{...event,locationId:'ats-location-b'}),/outside the active location/);
  const eventB = { ...event, campaignId:'fixture-campaign-b',runId:'fixture-run-b',locationId:'ats-location-b',companyId: 'ats-fixture-b', workspaceId: 'ats-fixture-b-marketing' };
  assert.throws(() => project({ ...eventB, workspaceId: event.workspaceId }), /outside the active company/);
  project(eventB);
  const ids = new Set(cards().map(row => row.id));
  assert.equal(cards(eventB.companyId).length, 8);
  assert.ok(cards(eventB.companyId).every(row => !ids.has(row.id)));
});

test('publishing and unsupported states never close a campaign, verified delivery closes it', () => {
  for (const status of ['Testing', 'Published', 'Verified']) {
    project({ ...event, status, stages: { page: 'done', review: 'done' } });
    assert.equal(cards().find(row => row.stage_slug === 'epic')?.status, 'review');
  }
  project({ ...event, stages: { page: 'future-unrecognized-state' } });
  const page = cards().find(row => row.stage_slug === 'page')!;
  const latest = db.prepare('SELECT to_status FROM task_events WHERE task_id = ? ORDER BY created_at DESC LIMIT 1')
    .get(page.id) as { to_status: string };
  assert.equal(latest.to_status, 'ats-unknown');
  project({
    ...event, status: 'Verified',
    stages: { page: 'done', agent: 'done', workflow: 'done', tracking: 'done', creative: 'done', review: 'done', delivery: 'done' },
  });
  assert.equal(cards().find(row => row.stage_slug === 'epic')?.status, 'done');
});

test('provider errors stay private and archived campaigns restore from authoritative snapshots', () => {
  const privateIssue = 'synthetic private provider payload';
  project({ ...event, status: 'Needs attention', issue: privateIssue, stages: { page: 'blocked' } });
  assert.ok(cards().every(row => !row.description.includes(privateIssue)));
  project({ ...event, status: 'Archived' });
  assert.ok(cards().every(row => row.archived_at));
  project(event);
  assert.ok(cards().every(row => row.archived_at === null));
});

test('entry and engine ownership use explicit recognized values', () => {
  assert.equal(normalizeBoardSource('ad-to-text-system'), 'ad-to-text-system');
  assert.equal(isEngineOwnedBoardSource('ad-to-text-system'), true);
  for (const payload of [undefined, null, { enabled: false }, { enabled: 'true' }, { ok: true }]) {
    assert.equal(shouldShowAdToTextEntry(payload), false);
  }
  assert.equal(shouldShowAdToTextEntry({ enabled: true }), true);
});
