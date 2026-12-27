import {createHash,randomUUID} from 'node:crypto';
import {type DB,type Profile,type Campaign,requireThat} from './store';
import {field} from './events';
import type {Body} from './jobs';
import {AD_TO_TEXT_BOARD_SOURCE} from '../board-sources';
import {adToTextBoardIds} from './board';
export {bindSkill6PageTask} from './board';

const ACKNOWLEDGEMENT_WINDOW_MS = 30 * 60_000;
const NOTICE_LIMIT = 25;
type Role = 'owner' | 'backup';
type HandoffState = 'open' | 'accepted' | 'resolved';
type Handoff = {
 campaign: string; id: string; contact: string; thread: string;
 assignee: string; backup: string; state: HandoffState;
 opened: number; due: number; changed: number;
};
type NoticeReceipt = {
 id: string; campaign: string; handoff: string; role: Role;
 assignee: string; taskId: string; receipt: string;
};

function stableId(parts: string[]): string {
 return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function boardTaskId(c: Campaign, h: Handoff): string {
 return 'ats-handoff-' + stableId([c.company,c.workspace,c.id,h.id]);
}

function readHandoff(db: DB, campaignId: string, id: string): Handoff | undefined {
 return db.prepare('SELECT * FROM ats_handoff WHERE campaign=? AND id=?').get(campaignId,id) as Handoff|undefined;
}

function visibleAssignee(name: string): string {
 return name.replace(/[\x00-\x1f\x7f]/g,' ').trim().slice(0,120);
}

function handoffTask(db: DB, c: Campaign, h: Handoff, role: Role) {
 const taskId = boardTaskId(c,h);
 const workspace = db.prepare('SELECT slug FROM workspaces WHERE id=? AND company_id=? AND archived_at IS NULL')
   .get(c.workspace,c.company) as {slug:string}|undefined;
 requireThat(workspace,'Handoff workspace is unavailable.',409);
 const department = workspace.slug;
 const entry = db.prepare(`SELECT revision FROM ats_message WHERE location=? AND campaign=? AND contact=? AND thread=?
   AND decision IN ('claimed','handoff') AND pilot=0 AND atMs<=? ORDER BY atMs DESC,message DESC LIMIT 1`)
   .get(c.location,c.id,h.contact,h.thread,h.opened) as {revision:number}|undefined;
 const revision = entry?.revision;
 const board = revision ? adToTextBoardIds(c.company,c.id,revision) : undefined;
 const parent = board && db.prepare('SELECT campaign_id FROM tasks WHERE id=? AND workspace_id=? AND source=? AND campaign_id=?')
   .get(board.parentId,c.workspace,AD_TO_TEXT_BOARD_SOURCE,board.groupId) as {campaign_id:string|null}|undefined;
 const params = new URLSearchParams({campaignId:c.id,section:'handoffs',...(revision?{revision:String(revision)}:{})});
 const href = '/ad-to-text?' + params;
 const title = role==='backup' ? 'Ad to Text handoff · Backup needed' : 'Ad to Text handoff';
 const assignee = visibleAssignee(role==='backup'?h.backup:h.assignee);
 requireThat(assignee,'The approval needs a named internal handoff assignee.',409);
 const status = h.state==='resolved'?'done':h.state==='accepted'?'in_progress':'assigned';
 const label = h.state==='resolved'?'Resolved':h.state==='accepted'?'Accepted':
   role==='backup'?'Awaiting the backup owner':'Awaiting the assigned owner';
 const description = ['Status: '+label,'Accountable role: '+assignee,
   'Open the private campaign to review and continue the handoff.'].join('\n');
 const now = new Date().toISOString();
 const previous = db.prepare('SELECT source,workspace_id,status,title,description FROM tasks WHERE id=?').get(taskId) as {source:string;workspace_id:string;status:string;title:string;description:string}|undefined;
 requireThat(!previous || (previous.source===AD_TO_TEXT_BOARD_SOURCE && previous.workspace_id===c.workspace),
   'Handoff board record belongs to a different workspace.',409);
 if (previous && previous.status===status && previous.title===title && previous.description===description) return taskId;
 if (previous) {
  // U99-RAW-STATUS-WRITER: the handoff ledger owns this card lifecycle.
  db.prepare(`UPDATE tasks SET status=?,title=?,description=?,result_location=?,campaign_id=COALESCE(?,campaign_id),
    parent_task_id=COALESCE(?,parent_task_id),completed_at=?,last_progress_at=?,updated_at=? WHERE id=?`)
    .run(status,title,description,href,parent?.campaign_id??null,parent?board!.parentId:null,
      status==='done'?now:null,now,now,taskId);
 } else {
  db.prepare(`INSERT INTO tasks (id,source,workspace_id,department,campaign_id,parent_task_id,status,
    title,description,result_location,priority,completed_at,created_at,updated_at,last_progress_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,'high',?,?,?,?)`)
    .run(taskId,AD_TO_TEXT_BOARD_SOURCE,c.workspace,department,parent?.campaign_id??null,parent?board!.parentId:null,
      status,title,description,href,status==='done'?now:null,now,now,now);
 }
 const last = db.prepare('SELECT MAX(created_at) AS at FROM task_events WHERE task_id=?').get(taskId) as {at:string|null};
 const lastMs=last.at?Date.parse(last.at):0;
 const eventAt=new Date(Math.max(Date.parse(now),Number.isFinite(lastMs)?lastMs+1:0)).toISOString();
 db.prepare('INSERT INTO task_events (id,task_id,from_status,to_status,actor,reason,created_at) VALUES(?,?,?,?,?,?,?)')
   .run(randomUUID(),taskId,previous?.status??status,status,AD_TO_TEXT_BOARD_SOURCE,label,eventAt);

 // Company-wide event subscribers may not be the registered owner.
 // The authenticated board read is the only delivery path for this card.
 return taskId;
}

function hasBackupReceipt(db: DB, c: Campaign, h: Handoff): boolean {
 return Boolean(db.prepare("SELECT 1 FROM ats_notice WHERE campaign=? AND handoff=? AND role='backup' AND receipt LIKE 'kanban:%'")
   .get(c.id,h.id));
}

function receiveNotice(db: DB, c: Campaign, h: Handoff, role: Role): NoticeReceipt | null {
 const id='ats-notice-'+stableId([c.company,c.workspace,c.id,h.id,role]);
 const prior=db.prepare('SELECT receipt FROM ats_notice WHERE id=?').get(id) as {receipt:string|null}|undefined;
 if (prior?.receipt) return null;
 const taskId=handoffTask(db,c,h,role);
 const receipt='kanban:'+taskId+':'+role;
 db.prepare(`INSERT INTO ats_notice(id,campaign,handoff,role,receipt) VALUES(?,?,?,?,?)
   ON CONFLICT(id) DO UPDATE SET receipt=excluded.receipt WHERE ats_notice.receipt IS NULL`)
   .run(id,c.id,h.id,role,receipt);
 return {id,campaign:c.id,handoff:h.id,role,
   assignee:visibleAssignee(role==='backup'?h.backup:h.assignee),taskId,receipt};
}

function recordStateProjection(db: DB, c: Campaign, h: Handoff) {
 if (h.state==='open') return;
 const stateRole='state-'+h.state;
 const id='ats-notice-'+stableId([c.company,c.workspace,c.id,h.id,stateRole]);
 const previous=db.prepare('SELECT receipt FROM ats_notice WHERE id=?').get(id) as {receipt:string|null}|undefined;
 if(previous?.receipt)return;
 const role=hasBackupReceipt(db,c,h)?'backup':'owner';
 const taskId=handoffTask(db,c,h,role);
 db.prepare(`INSERT INTO ats_notice(id,campaign,handoff,role,receipt) VALUES(?,?,?,?,?)
   ON CONFLICT(id) DO UPDATE SET receipt=excluded.receipt WHERE ats_notice.receipt IS NULL`)
   .run(id,c.id,h.id,stateRole,'kanban:'+taskId+':'+stateRole);
}

export function recordHandoff(db:DB,c:Campaign,b:Body){
 if(b.pilot!==false||b.historical||b.reconciled||b.recordOnly)return;
 requireThat(b.campaignId===c.id&&b.locationId===c.location&&b.confirmed===true&&
   db.prepare('SELECT 1 FROM ats_campaign WHERE id=? AND company=? AND workspace=? AND location=?').get(c.id,c.company,c.workspace,c.location),
   'Handoff scope changed.',409);
 const kind=String(b.kind);
 if(!['handoff','handoff-accepted','handoff-resolved','released'].includes(kind))return;
 const id=field(b.objectId),time=Number(b.atMs),contact=field(b.contactId),thread=field(b.conversationId);
 requireThat(Number.isSafeInteger(time)&&time>0&&time<=Date.now()+60_000,'Missing handoff event time.');
 db.transaction(() => {
  const previous=readHandoff(db,c.id,id);
  if(kind==='handoff'){
   if(previous){
    requireThat(previous.contact===contact&&previous.thread===thread,'Conflicting handoff reference.',409);
    return;
   }
   const plan=db.prepare(`SELECT job FROM ats_run WHERE campaign=? AND revision=(
    SELECT revision FROM ats_message WHERE location=? AND campaign=? AND contact=? AND thread=?
       AND decision IN ('claimed','handoff') AND pilot=0 AND atMs<=? ORDER BY atMs DESC,message DESC LIMIT 1
   )`).get(c.id,c.location,c.id,contact,thread,time) as {job:string}|undefined;
   requireThat(plan,'Missing original conversation.');
   const job=JSON.parse(plan.job);
   requireThat(job.companyId===c.company&&job.workspaceId===c.workspace&&job.locationId===c.location&&
      job.campaignId===c.id&&job.command==='install'&&job.pilotOnly===false,'Unknown handoff owner.',409);
   const answers=job.answers;
   const assignee=visibleAssignee(field(answers.owner)),backup=visibleAssignee(field(answers.backupOwner));
   requireThat(assignee&&backup,'The approved plan needs an internal owner and backup.',409);
   const due=Math.max(time,Date.now())+ACKNOWLEDGEMENT_WINDOW_MS;
   db.prepare(`INSERT INTO ats_handoff (campaign,id,contact,thread,assignee,backup,state,opened,due,changed)
     VALUES(?,?,?,?,?,?,'open',?,?,?)`).run(c.id,id,contact,thread,assignee,backup,time,due,time);
   const created=readHandoff(db,c.id,id)!;
   try { db.transaction(() => receiveNotice(db,c,created,'owner'))(); }
   catch { /* Keep the handoff durable; the internal notice poll retries projection. */ }
   return;
  }

  if(!previous || previous.contact!==contact || previous.thread!==thread ||
     previous.changed>time || previous.state==='resolved') return;
  const next=kind==='handoff-accepted'?'accepted':'resolved';
  if(previous.state===next)return;
  db.prepare('UPDATE ats_handoff SET state=?,changed=? WHERE campaign=? AND id=?')
    .run(next,time,c.id,id);
  try { db.transaction(() => recordStateProjection(db,c,{...previous,state:next,changed:time}))(); }
  catch { /* The handoff ledger retains the provider-confirmed state. */ }
 }).immediate();
}

export function pendingHandoffs(db:DB,c:Campaign){
 const now=Date.now();
 return db.prepare(`SELECT h.id,h.state,h.opened,h.due,
 CASE WHEN (h.state='open' AND h.due<=?) OR EXISTS (SELECT 1 FROM ats_notice n
   WHERE n.campaign=h.campaign AND n.handoff=h.id AND n.role='backup' AND n.receipt LIKE 'kanban:%')
   THEN h.backup ELSE h.assignee END AS assignee,
 CASE WHEN h.state='open' AND h.due<=? THEN 1 ELSE 0 END AS overdue
 FROM ats_handoff h WHERE h.campaign=? AND h.state!='resolved' ORDER BY h.due LIMIT 100`).all(now,now,c.id);
}

/** One durable internal receipt per owner/backup action. Never calls an external sender. */
export function reminders(db:DB,p:Profile,b:Body){
 if(p.pilotOnly===true)return {ok:true,notices:[] as NoticeReceipt[]};
 if(b.acknowledge){
  const row=db.prepare(`SELECT n.receipt FROM ats_notice n JOIN ats_campaign c ON c.id=n.campaign
   WHERE n.id=? AND c.company=? AND c.workspace=? AND c.location=?`)
   .get(field(b.id),p.companyId,p.workspaceId,p.locationId) as {receipt:string|null}|undefined;
  requireThat(row?.receipt===field(b.acknowledge),'Reminder receipt does not match.',409);
  return {ok:true,notices:[]};
 }
 const now=Date.now();
 return db.transaction(() => {
  const open=db.prepare(`SELECT h.campaign,h.id
   FROM ats_handoff h JOIN ats_campaign c ON h.campaign=c.id
   WHERE h.state='open' AND c.company=? AND c.workspace=? AND c.location=?
   AND (NOT EXISTS(SELECT 1 FROM ats_notice n WHERE n.campaign=h.campaign AND n.handoff=h.id AND n.role='owner' AND n.receipt LIKE 'kanban:%')
    OR (h.due<=? AND NOT EXISTS(SELECT 1 FROM ats_notice n WHERE n.campaign=h.campaign AND n.handoff=h.id AND n.role='backup' AND n.receipt LIKE 'kanban:%')))
   ORDER BY h.due,h.id LIMIT ?`).all(p.companyId,p.workspaceId,p.locationId,now,NOTICE_LIMIT) as {campaign:string;id:string}[];
  const notices: NoticeReceipt[]=[];
  for(const item of open){
   const c=db.prepare('SELECT * FROM ats_campaign WHERE id=?').get(item.campaign) as Campaign;
   const h=readHandoff(db,item.campaign,item.id)!;
   const primary=receiveNotice(db,c,h,'owner');
   if(primary)notices.push(primary);
   if(h.due<=now){
    const backup=receiveNotice(db,c,h,'backup');
    if(backup)notices.push(backup);
   }
  }
  const stateUpdates=db.prepare(`SELECT h.campaign,h.id
    FROM ats_handoff h JOIN ats_campaign c ON c.id=h.campaign
    WHERE h.state IN ('accepted','resolved') AND c.company=? AND c.workspace=? AND c.location=?
    AND NOT EXISTS(SELECT 1 FROM ats_notice n WHERE n.campaign=h.campaign AND n.handoff=h.id
      AND n.role='state-'||h.state AND n.receipt LIKE 'kanban:%')
    ORDER BY h.changed,h.id LIMIT ?`).all(p.companyId,p.workspaceId,p.locationId,NOTICE_LIMIT) as {campaign:string;id:string}[];
  for(const item of stateUpdates){
   const c=db.prepare('SELECT * FROM ats_campaign WHERE id=?').get(item.campaign) as Campaign;
   recordStateProjection(db,c,readHandoff(db,item.campaign,item.id)!);
  }
  return {ok:true,notices};
 }).immediate();
}
