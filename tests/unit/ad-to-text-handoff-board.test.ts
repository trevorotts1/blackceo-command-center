import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import {getDb} from '../../src/lib/db';
import {setup, type Campaign, type Profile, type Run} from '../../src/lib/ad-to-text/store';
import {recordHandoff,reminders,bindSkill6PageTask} from '../../src/lib/ad-to-text/handoff';
import {skill6PageOperationKey} from '../../src/lib/ad-to-text/board';
import {TASK_REQUEST_SCHEMA_SQL} from '../../src/lib/task-request-identity';

const db=getDb();
const now=Date.now();
const company='handoff-fixture-company', workspace='handoff-fixture-workspace';
const location='handoff-fixture-location', campaign='handoff-fixture-campaign', runId='handoff-fixture-run';
const profile: Profile = {
  enabled:true,permissionRevision:'current',companyId:company,companyName:'Handoff Test Company',workspaceId:workspace,locationId:location,locationName:'Fixture',
  ownerSubject:'fixture',ownerChatId:'fixture',installationId:'fixture',domain:'example.invalid',
  lines:['+12025550123'],calendars:[],guideBase:'/guides',publicBase:'https://example.invalid/api/ad-to-text',
};
const planDigest='a'.repeat(64);
const bindings={pageId:'page-fixture',funnelId:'funnel-fixture',stepId:'step-fixture',pageContentDigest:'b'.repeat(64)};
const input={
  campaignId:campaign,locationId:location,confirmed:true,pilot:false,objectId:'private-handoff-id',contactId:'private-contact-id',conversationId:'private-conversation-id',atMs:now,
};

test.before(() => {
 setup(db);
 db.exec(TASK_REQUEST_SCHEMA_SQL);
 db.prepare('INSERT INTO companies(id,name,slug) VALUES(?,?,?)').run(company,'Fixture Company',company);
 db.prepare('INSERT INTO workspaces(id,name,slug,company_id) VALUES(?,?,?,?)')
   .run(workspace,'Fixture Workspace',workspace,company);
 db.prepare(`INSERT INTO ats_campaign(id,company,location,workspace,prefix,revision,step,answers,status,runId,updated)
   VALUES(?,?,?,?,?,1,0,'{}','Published',?,?)`).run(campaign,company,location,workspace,'AAAA',runId,now);
 db.prepare(`INSERT INTO ats_run(id,campaign,revision,status,job,stages,bindings,updated)
   VALUES(?,?,1,'Published',?,'{}',?,?)`).run(runId,campaign,
   JSON.stringify({companyId:company,workspaceId:workspace,locationId:location,installationId:profile.installationId,permissionRevision:profile.permissionRevision,command:'install',revision:1,runId,campaignId:campaign,pilotOnly:false,planDigest,answers:{owner:'Jamie Owner',backupOwner:'Riley Backup'}}),JSON.stringify(bindings),now);
 db.prepare(`INSERT INTO ats_message(location,provider,message,campaign,revision,contact,thread,variant,decision,atMs,pilot)
   VALUES(?,'ghl','fixture-message',?,1,?,?,'A','claimed',?,0)`)
   .run(location,campaign,input.contactId,input.conversationId,now-1);
});

test('one internal card, at most one backup receipt, preserved scope and no contact data', () => {
 const c=db.prepare('SELECT * FROM ats_campaign WHERE id=?').get(campaign) as Campaign;
 recordHandoff(db,c,{...input,kind:'handoff'});
 recordHandoff(db,c,{...input,kind:'handoff'});
 assert.equal(reminders(db,profile,{}).notices.length,0);
 db.prepare('UPDATE ats_handoff SET due=0 WHERE campaign=? AND id=?').run(campaign,input.objectId);
 assert.equal(reminders(db,{...profile,workspaceId:'foreign-workspace'},{}).notices.length,0);
 const notices=reminders(db,profile,{}).notices;
 assert.equal(notices.length,1);
 assert.equal(notices[0].role,'backup');
 assert.equal(notices[0].assignee,'Riley Backup');
 assert.equal(reminders(db,profile,{}).notices.length,0);
 const row=db.prepare('SELECT title,description,result_location FROM tasks WHERE id=?').get(notices[0].taskId);
 assert.doesNotMatch(JSON.stringify(row),/private-contact-id|private-conversation-id|private-handoff-id/);
 recordHandoff(db,c,{...input,kind:'handoff-accepted',atMs:now+1});
 recordHandoff(db,c,{...input,kind:'handoff-resolved',atMs:now+2});
 assert.deepEqual(db.prepare('SELECT status FROM tasks WHERE id=?').get(notices[0].taskId),{status:'done'});
});

test('page task requires the exact Skill 6 request key and saved native page identities', () => {
 db.prepare("UPDATE ats_campaign SET status='Building' WHERE id=?").run(campaign);
 db.prepare("UPDATE ats_run SET status='Building',fence='fixture-fence',untilMs=? WHERE id=?").run(Date.now()+120000,runId);
 const r=db.prepare('SELECT * FROM ats_run WHERE id=?').get(runId) as Run;
 const proof={...bindings,fence:'fixture-fence',companyId:company,workspaceId:workspace,locationId:location,campaignId:campaign,
   revision:1,runId,planDigest,operationId:skill6PageOperationKey(runId)};
 const taskId='skill6-existing-fixture-card';
 db.prepare("INSERT INTO tasks(id,title,workspace_id,source) VALUES(?, 'Fixture funnel', ?, 'funnel')").run(taskId,workspace);
 assert.equal(bindSkill6PageTask(db,profile,r,{...proof,taskId}).pageTaskId,null);
 db.prepare("INSERT INTO task_request_keys (company_id,source,operation_id,payload_sha256,task_id,created_at) VALUES(?,'funnel',?,?,?,?)")
   .run(company,proof.operationId,'c'.repeat(64),taskId,new Date(now).toISOString());
 assert.equal(bindSkill6PageTask(db,profile,r,{...proof,pageId:'other-page'}).pageTaskId,null);
 assert.equal(bindSkill6PageTask(db,profile,r,{...proof,fence:'stale'}).pageTaskId,null);
 assert.equal(bindSkill6PageTask(db,profile,r,proof).pageTaskId,taskId);
 assert.deepEqual(db.prepare("SELECT json_extract(bindings,'$.pageTaskId') AS id FROM ats_run WHERE id=?").get(runId),{id:taskId});
});
