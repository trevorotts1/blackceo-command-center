import './_isolated-db';
import assert from 'node:assert/strict';
import test from 'node:test';
import { getDb } from '../../src/lib/db';
import {setup, syncBoard, type Profile} from '../../src/lib/ad-to-text/store';
import { projectAdToText, adToTextBoardIds, skill6PageOperationKey, type AdToTextBoardEvent } from '../../src/lib/ad-to-text/board';
import { normalizeBoardSource, isEngineOwnedBoardSource } from '../../src/lib/board-sources';
import { shouldShowAdToTextEntry } from '../../src/lib/nav-gating';
import { TASK_REQUEST_SCHEMA_SQL } from '../../src/lib/task-request-identity';
import { loadTaskRow } from '../../src/lib/board/task-row-projection';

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

test('syncBoard reconciles one missed Skill 6 page-task binding and refuses a conflicting parent', () => {
  db.exec(TASK_REQUEST_SCHEMA_SQL);
  const company = event.companyId;
  const location = event.locationId;
  const workspace = event.workspaceId;
  const profile = { companyId: company, locationId: location, workspaceId: workspace } as Profile;
  const pageBindings = {
    pageId: 'page-reconcile-fixture',
    funnelId: 'funnel-reconcile-fixture',
    stepId: 'step-reconcile-fixture',
    pageContentDigest: 'b'.repeat(64),
  };
  const seedRun = (campaignId: string, prefix: string, runId: string) => {
    const job = {
      companyId: company, workspaceId: workspace, locationId: location,
      installationId: 'fixture-installation', permissionRevision: 'current',
      command: 'install', revision: 1, runId, campaignId, planDigest: 'a'.repeat(64),
      answers: { offer: 'Community Workshop' },
    };
    db.prepare(`INSERT INTO ats_campaign(id,company,location,workspace,prefix,revision,step,answers,status,runId,updated)
      VALUES(?,?,?,?,?,1,0,'{}','Building',?,?)`)
      .run(campaignId, company, location, workspace, prefix, runId, Date.now());
    db.prepare(`INSERT INTO ats_run(id,campaign,revision,status,job,stages,bindings,updated)
      VALUES(?,?,1,'Building',?,?,?,?)`)
      .run(runId, campaignId, JSON.stringify(job), JSON.stringify({ page: 'done' }), JSON.stringify(pageBindings), Date.now());
  };
  const addSkill6PageTask = (runId: string, taskId: string, parentTaskId: string | null) => {
    db.prepare('INSERT INTO tasks(id,title,workspace_id,source,parent_task_id) VALUES(?, ?, ?, ?, ?)')
      .run(taskId, 'Fixture funnel', workspace, 'funnel', parentTaskId);
    db.prepare(`INSERT INTO task_request_keys (company_id,source,operation_id,payload_sha256,task_id,created_at)
      VALUES(?,'funnel',?,?,?,?)`)
      .run(company, skill6PageOperationKey(runId), 'c'.repeat(64), taskId, new Date(Date.now()).toISOString());
  };

  seedRun('reconcile-fixture-campaign', 'RECO', 'reconcile-fixture-run');
  syncBoard(db, profile);
  addSkill6PageTask('reconcile-fixture-run', 'skill6-reconcile-fixture-card', null);
  syncBoard(db, profile);
  const { groupId, parentId } = adToTextBoardIds(company, 'reconcile-fixture-campaign', 1);
  assert.deepEqual(
    db.prepare("SELECT json_extract(bindings,'$.pageTaskId') AS id FROM ats_run WHERE id=?").get('reconcile-fixture-run'),
    { id: 'skill6-reconcile-fixture-card' },
  );
  assert.deepEqual(
    db.prepare('SELECT parent_task_id, archived_at FROM tasks WHERE id=?').get('skill6-reconcile-fixture-card'),
    { parent_task_id: parentId, archived_at: null },
  );
  assert.equal(
    (db.prepare(`SELECT COUNT(*) AS total FROM tasks WHERE source='ad-to-text-system'
      AND campaign_id=? AND stage_slug='page' AND archived_at IS NULL`).get(groupId) as { total: number }).total,
    0,
  );

  seedRun('reconcile-conflict-campaign', 'RECP', 'reconcile-conflict-run');
  db.prepare("INSERT INTO tasks(id,title,workspace_id,source) VALUES('foreign-parent-card','Foreign parent',?,'manual')")
    .run(workspace);
  addSkill6PageTask('reconcile-conflict-run', 'skill6-conflict-fixture-card', 'foreign-parent-card');
  syncBoard(db, profile);
  assert.deepEqual(
    db.prepare("SELECT json_extract(bindings,'$.pageTaskId') AS id FROM ats_run WHERE id=?").get('reconcile-conflict-run'),
    { id: null },
  );
  assert.deepEqual(
    db.prepare('SELECT parent_task_id FROM tasks WHERE id=?').get('skill6-conflict-fixture-card'),
    { parent_task_id: 'foreign-parent-card' },
  );
});

test('a card stops saying Published once its proof is older than 15 minutes',()=>{
  project({...event,status:'Published'});
  const card=()=>loadTaskRow(adToTextBoardIds(event.companyId,event.campaignId,event.revision).parentId)!
    .description!.split('\n')[0];
  const proven=(minutes:number)=>db.prepare("INSERT OR REPLACE INTO ats_events VALUES(?,'automation-checked','{}',?)")
    .run(event.runId,Date.now()-minutes*60_000);
  assert.equal(card(),'Status: Not checked'); // no proof at all
  proven(14);
  assert.equal(card(),'Status: Published');
  proven(16);
  assert.equal(card(),'Status: Not checked');
  project({...event,status:'Paused'});
  assert.equal(card(),'Status: Paused'); // only a Published or Verified claim ages
  // Another system's card with the same words is left alone.
  db.prepare("INSERT INTO tasks(id,title,description,workspace_id) VALUES('plain','Plain',?,?)")
    .run('Status: Published\nRun: other',event.workspaceId);
  assert.equal(loadTaskRow('plain')!.description,'Status: Published\nRun: other');
});
