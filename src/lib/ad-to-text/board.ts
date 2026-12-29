import { createHash, randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { AD_TO_TEXT_BOARD_SOURCE } from '../board-sources';
import type { TaskStatus } from '../types';
import { ensureCampaignCompanyColumn } from '../campaigns';
import type { Profile, Run } from './store';

export interface AdToTextBoardEvent {
  locationId: string;
  companyId: string;
  workspaceId: string;
  campaignId: string;
  revision: number;
  runId: string;
  name: string;
  status: string;
  stages: Record<string, string>;
  issue?: string;
  /** Existing Skill 6 task resolved through the authenticated page binding. */
  pageTaskId?: string;
}

const STAGES = {
  page: ['Mobile page', 'Page installer'],
  agent: ['Conversation AI', 'Conversation installer'],
  workflow: ['Campaign workflow', 'Workflow installer'],
  tracking: ['Attribution', 'Attribution worker'],
  creative: ['Four-ad kit', 'Creative worker'],
  review: ['Independent review', 'Independent reviewer'],
  delivery: ['Delivery', 'Campaign operator'],
} as const;

const STAGE_STATUS = new Map<string, TaskStatus>([
  ['waiting', 'backlog'], ['running', 'in_progress'], ['blocked', 'blocked'],
  ['review', 'review'], ['done', 'done'],
]);

const PARENT_STATUS = new Map<string, TaskStatus>([
  ['Building', 'in_progress'], ['Built', 'review'], ['Testing', 'review'],
  ['Published', 'review'], ['Needs attention', 'blocked'], ['Paused', 'blocked'],
  ['Archived', 'backlog'], ['Verified', 'review'],
]);

/** Published is a claim with a time on it: stale once the newest proof for the live run is 15 minutes old. */
export function proof(db: Database.Database, liveRunId: string | null) {
  const row = liveRunId ? db.prepare("SELECT atMs FROM ats_events WHERE runId=? AND eventId='automation-checked'")
    .get(liveRunId) as { atMs: number } | undefined : undefined;
  return { lastChecked: row?.atMs, notChecked: !!liveRunId && !(row && Date.now() - row.atMs <= 15 * 60_000) };
}

/** A stored board card never ages by itself, so its Published line is checked each time it is read. */
export function agedCard(db: Database.Database, description: string): string {
  const run = /^Run: (.+)$/m.exec(description)?.[1];
  return run && /^Status: (Published|Verified)$/m.test(description) && proof(db, run).notChecked
    ? description.replace(/^Status: .*$/m, 'Status: Not checked') : description;
}

function projectionId(parts: (string | number)[]): string {
  return 'ats-' + createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function adToTextBoardIds(companyId: string, campaignId: string, revision: number) {
  const groupId = projectionId([companyId, campaignId, revision]);
  return { groupId, parentId: projectionId([groupId, 'epic']) };
}

/** The managed page producer receives this exact request key for its existing board record. */
export function skill6PageOperationKey(runId: string): string {
  return 'ad-to-text-page:' + runId;
}

type PageProof = {
  fence?: unknown;
  taskId?: unknown;
  operationId?: unknown;
  companyId?: unknown;
  workspaceId?: unknown;
  locationId?: unknown;
  campaignId?: unknown;
  revision?: unknown;
  runId?: unknown;
  planDigest?: unknown;
  pageId?: unknown;
  funnelId?: unknown;
  stepId?: unknown;
  pageContentDigest?: unknown;
};

const PAGE_DIGEST = /^[a-f0-9]{64}$/;
const RESOLVED_ID = /^[A-Za-z0-9_-]{1,256}$/;
const UNRESOLVED_TEXT = /\{\{|\}\}|\$\{|<%=|%>|\$ATS\.|^(?:undefined|null|pending|unresolved|tbd|todo)$/i;

function resolvedId(value: unknown): value is string {
  return typeof value === 'string' && RESOLVED_ID.test(value) && !UNRESOLVED_TEXT.test(value);
}

function existingSkill6PageTask(
  db: Database.Database,
  companyId: string,
  workspaceId: string,
  runId: string,
) {
  return db.prepare(`
    SELECT t.id, t.parent_task_id FROM task_request_keys k
    JOIN tasks t ON t.id=k.task_id
    JOIN workspaces w ON w.id=t.workspace_id
    WHERE k.company_id=? AND k.operation_id=?
      AND w.company_id=k.company_id AND w.id=? AND w.archived_at IS NULL
      AND t.source=k.source AND t.source IN ('funnel','web-development') AND t.archived_at IS NULL
    GROUP BY t.id
    LIMIT 2
  `).all(companyId, skill6PageOperationKey(runId), workspaceId) as { id: string; parent_task_id: string | null }[];
}

/** Resolve a task ID only after a leased worker supplies saved native page evidence. */
export function bindSkill6PageTask(db: Database.Database, p: Profile, run: Run, proof: PageProof) {
  const scope = db.prepare(`SELECT 1 FROM ats_campaign c JOIN ats_run r ON r.campaign=c.id AND c.runId=r.id AND c.revision=r.revision
    WHERE c.id=? AND c.company=? AND c.workspace=? AND c.location=? AND r.id=? AND r.revision=?
      AND r.status='Building' AND c.status='Building' AND r.fence=? AND r.untilMs>? AND r.bindings=? AND r.job=?`)
    .get(run.campaign,p.companyId,p.workspaceId,p.locationId,run.id,run.revision,proof.fence??null,Date.now(),run.bindings,run.job);
  const job = JSON.parse(run.job);
  const installed = JSON.parse(run.bindings);
  const matched = scope && job.command==='install' && job.companyId===p.companyId && job.workspaceId===p.workspaceId &&
    job.locationId===p.locationId && job.installationId===p.installationId && job.permissionRevision===p.permissionRevision &&
    job.campaignId===run.campaign && job.runId===run.id && job.revision===run.revision &&
    proof.companyId===p.companyId && proof.workspaceId===p.workspaceId && proof.locationId===p.locationId &&
    proof.campaignId===run.campaign && proof.revision===run.revision && proof.runId===run.id &&
    proof.operationId===skill6PageOperationKey(run.id) &&
    typeof job.planDigest==='string' && /^[a-f0-9]{64}$/.test(job.planDigest) && proof.planDigest===job.planDigest &&
    (['pageId','funnelId','stepId','pageContentDigest'] as const).every(key =>
      typeof installed[key]==='string' && installed[key].length>0 && proof[key]===installed[key]);
  if (!matched) return { pageTaskId: null, reason: 'unproven-page-binding' } as const;
  if (!PAGE_DIGEST.test(String(installed.pageContentDigest ?? '')) ||
      !(['pageId','funnelId','stepId'] as const).every(key => resolvedId(installed[key])) ||
      (Object.hasOwn(installed, 'fragment') && (
        typeof installed.fragment !== 'string' || !installed.fragment ||
        createHash('sha256').update(installed.fragment, 'utf8').digest('hex') !== installed.pageContentDigest))) {
    return { pageTaskId: null, reason: 'unproven-page-binding' } as const;
  }

  if (proof.taskId !== undefined && (typeof proof.taskId !== 'string' || !proof.taskId.trim() || proof.taskId.length>180)) {
    return { pageTaskId: null, reason: 'invalid-page-task' } as const;
  }
  const rows = existingSkill6PageTask(db,p.companyId,p.workspaceId,run.id);
  const {parentId} = adToTextBoardIds(p.companyId,run.campaign,run.revision);
  const row = rows[0];
  if (rows.length!==1 || (proof.taskId!==undefined&&proof.taskId!==row.id) ||
      (installed.pageTaskId && installed.pageTaskId!==row.id) || (row.parent_task_id && row.parent_task_id!==parentId)) {
    return { pageTaskId: null, reason: 'missing-or-conflicting-project' } as const;
  }
  db.prepare('UPDATE ats_run SET bindings=?, dirty=1 WHERE id=? AND campaign=?')
    .run(JSON.stringify({...installed,pageTaskId:row.id}),run.id,run.campaign);
  return { pageTaskId: row.id, reason: 'linked' } as const;
}

/**
 * Reconcile a missed Skill 6 page-task binding from durable IDs after a board
 * sync outage. The worker's page-task call is only possible during its lease;
 * when that call fails or lands before the Skill 6 card is visible, the saved
 * native page identities and the Skill 6 request key are still durable. Bind
 * the one matching task so the projection reuses it instead of keeping a
 * duplicate standalone page card.
 */
export function reconcileSkill6PageTasks(db: Database.Database, p: Profile): void {
  let candidates: Run[];
  try {
    candidates = db.prepare(`SELECT r.* FROM ats_run r JOIN ats_campaign c ON c.id=r.campaign
      WHERE c.company=? AND c.location=? AND c.workspace=?
        AND json_extract(r.bindings,'$.pageId') IS NOT NULL
        AND (json_extract(r.bindings,'$.pageTaskId') IS NULL OR json_extract(r.bindings,'$.pageTaskId')='')
      ORDER BY r.updated DESC LIMIT 25`)
      .all(p.companyId,p.locationId,p.workspaceId) as Run[];
  } catch { return; }
  for (const row of candidates) {
    try {
      db.transaction(() => {
        const current = db.prepare('SELECT * FROM ats_run WHERE id=? AND campaign=?')
          .get(row.id,row.campaign) as Run|undefined;
        if (!current) return;
        const job = JSON.parse(current.job);
        const installed = JSON.parse(current.bindings);
        if (installed.pageTaskId || !resolvedId(installed.pageId) ||
            !resolvedId(installed.funnelId) || !resolvedId(installed.stepId) ||
            !PAGE_DIGEST.test(String(installed.pageContentDigest ?? '')) ||
            (Object.hasOwn(installed,'fragment') && (
              typeof installed.fragment!=='string' || !installed.fragment ||
              createHash('sha256').update(installed.fragment,'utf8').digest('hex')!==installed.pageContentDigest))) return;
        if (job.companyId!==p.companyId || job.workspaceId!==p.workspaceId ||
            job.locationId!==p.locationId || job.campaignId!==current.campaign ||
            job.runId!==current.id || job.command!=='install' ||
            !Number.isSafeInteger(job.revision) || job.revision!==current.revision) return;
        const rows = existingSkill6PageTask(db,p.companyId,p.workspaceId,current.id);
        const task = rows[0];
        const {parentId} = adToTextBoardIds(p.companyId,current.campaign,current.revision);
        if (rows.length!==1 || (task.parent_task_id && task.parent_task_id!==parentId)) return;
        db.prepare('UPDATE ats_run SET bindings=?, dirty=1 WHERE id=? AND campaign=? AND bindings=?')
          .run(JSON.stringify({...installed,pageTaskId:task.id}),current.id,current.campaign,current.bindings);
      }).immediate();
    } catch { /* Dirty/retry state stays durable for the next sync. */ }
  }
}

function cardTitle(value: string): string {
  return value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 180) || 'Ad to Text System';
}

/**
 * Mirror the latest accepted, persisted snapshot. The campaign service owns
 * worker ordering and should read the current snapshot again on an outbox retry.
 * SQLite writes and lifecycle events land together. This path never dispatches,
 * runs generic QC, or delivers a notification.
 */
export function projectAdToText(db: Database.Database, event: AdToTextBoardEvent): void {
  if (!event.runId || event.status === 'Draft') return;

  const { companyId, workspaceId, campaignId, revision } = event;
  const {groupId, parentId} = adToTextBoardIds(companyId,campaignId,revision);
  const title = cardTitle(event.name);
  const now = new Date().toISOString();
  const verified = event.status === 'Verified' &&
    event.stages.review === 'done' && event.stages.delivery === 'done';
  const parentStatus = verified ? 'done' : PARENT_STATUS.get(event.status) ?? null;
  const archive = event.status === 'Archived';

  db.transaction(() => {
    ensureCampaignCompanyColumn(db);
    const workspace = db.prepare(
      'SELECT slug FROM workspaces WHERE id = ? AND company_id = ? AND archived_at IS NULL',
    ).get(workspaceId, companyId) as { slug: string } | undefined;
    if (!workspace) throw new Error('Campaign board workspace is outside the active company');
    const department = workspace.slug;
    const saved=db.prepare(`SELECT r.status,r.job,r.bindings,r.stages FROM ats_campaign c JOIN ats_run r ON r.campaign=c.id
      WHERE c.id=? AND c.company=? AND c.workspace=? AND c.location=? AND r.revision=? AND r.id=?`)
      .get(campaignId,companyId,workspaceId,event.locationId,revision,event.runId) as Pick<Run,'status'|'job'|'bindings'|'stages'>|undefined;
    if(!saved)throw new Error('Campaign board source is outside the active location');
    const job=JSON.parse(saved.job);
    if(job.companyId!==companyId||job.workspaceId!==workspaceId||job.locationId!==event.locationId||
       job.campaignId!==campaignId||job.runId!==event.runId||job.answers?.offer!==event.name||
       saved.status!==event.status||saved.stages!==JSON.stringify(event.stages)||
       JSON.parse(saved.bindings).pageTaskId!==event.pageTaskId){
      throw new Error('Campaign board source changed');
    }

    db.prepare(`
      INSERT INTO campaigns (id, name, status, description, department_ids, workspace_id, company_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, '[]', ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, status = excluded.status, updated_at = excluded.updated_at
      WHERE campaigns.company_id = excluded.company_id AND campaigns.workspace_id = excluded.workspace_id
        AND (campaigns.name <> excluded.name OR campaigns.status <> excluded.status)
    `).run(groupId, title, verified ? 'complete' : 'active', 'Ad to Text System campaign revision',
      workspaceId, companyId, now, now);
    const group = db.prepare('SELECT 1 FROM campaigns WHERE id = ? AND workspace_id = ? AND company_id = ?')
      .get(groupId, workspaceId, companyId);
    if (!group) throw new Error('Campaign board group already belongs to another workspace');

    const readTask = db.prepare(`
      SELECT id, status, title, description, result_location, source, workspace_id, campaign_id,
             parent_task_id, archived_at, completed_at, block_reason, block_needs
      FROM tasks WHERE id = ?
    `);
    type TaskRow = {
      id: string; status: TaskStatus; title: string; description: string | null;
      result_location: string | null; source: string | null; workspace_id: string | null;
      campaign_id: string | null; parent_task_id: string | null; archived_at: string | null;
      block_reason: string | null; block_needs: string | null; completed_at: string | null;
    };
    const insertTask = db.prepare(`
      INSERT INTO tasks (id, title, description, status, priority, workspace_id, department, campaign_id,
        stage_slug, parent_task_id, source, result_location, block_reason, block_needs, archived_at,
        completed_at, created_at, updated_at, last_progress_at)
      VALUES (@id, @title, @description, @status, 'medium', @workspaceId, @department, @groupId,
        @stage, @parent, @source, @href, @reason, @needs, @archivedAt, @completedAt, @now, @now, @now)
    `);
    // U99-RAW-STATUS-WRITER: atomic projection of the campaign-owned snapshot.
    const updateTask = db.prepare(`
      UPDATE tasks SET title = @title, description = @description, status = @status, result_location = @href,
        block_reason = @reason, block_needs = @needs, archived_at = @archivedAt,
        completed_at = @completedAt, updated_at = @now, last_progress_at = @now WHERE id = @id
    `);
    const lastEvent = db.prepare('SELECT MAX(created_at) AS time FROM task_events WHERE task_id = ?');
    const recordEvent = db.prepare(`
      INSERT INTO task_events (id, task_id, from_status, to_status, actor, reason, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    function writeCard(
      stage: string, label: string, role: string, status: TaskStatus | null, display: string,
    ): void {
      const isParent = stage === 'epic';
      const id = isParent ? parentId : projectionId([groupId, stage]);
      const previous = readTask.get(id) as TaskRow | undefined;
      if (previous && (previous.source !== AD_TO_TEXT_BOARD_SOURCE ||
        previous.workspace_id !== workspaceId || previous.campaign_id !== groupId ||
        previous.parent_task_id !== (isParent ? null : parentId))) {
        throw new Error('Campaign board card scope mismatch');
      }
      const href = '/ad-to-text?' + new URLSearchParams({
        campaignId, ...(isParent ? {} : { stage }), revision: String(revision),
      });
      const cardName = isParent ? 'Ad to Text System · ' + title : label + ' · ' + title;
      const reason = status === 'blocked'
        ? event.status === 'Paused' ? 'Campaign paused by the owner' : label + ' needs attention'
        : null;
      const needs = reason ? 'Open the campaign to see the recovery action.' : null;
      const description = [
        'Status: ' + display,
        'Accountable role: ' + role,
        'Campaign: ' + campaignId,
        'Revision: ' + revision,
        'Run: ' + event.runId,
        ...(event.issue && (status === 'blocked' || isParent) ? ['See the campaign for the recorded issue.'] : []),
      ].join('\n');
      const archivedAt = archive ? previous?.archived_at ?? now : null;
      const mirroredStatus = status ?? 'backlog';
      const changes = !previous || previous.title !== cardName || previous.description !== description ||
        previous.status !== mirroredStatus || previous.result_location !== href ||
        previous.archived_at !== archivedAt || previous.block_reason !== reason || previous.block_needs !== needs;
      if (!changes) return;
      const record = {
        id, title: cardName, description, status: mirroredStatus, workspaceId, department,
        groupId, stage, parent: isParent ? null : parentId, source: AD_TO_TEXT_BOARD_SOURCE,
        href, reason, needs, archivedAt,
        completedAt: mirroredStatus === 'done' ? previous?.completed_at ?? now : null, now,
      };
      if (previous) updateTask.run(record);
      else insertTask.run(record);

      // Store a stable sentinel for an unknown producer status. The existing
      // board lifecycle projection surfaces it in the attention column.
      const latest = lastEvent.get(id) as { time: string | null };
      const latestMs = latest.time ? Date.parse(latest.time) : NaN;
      const nowMs = Date.parse(now);
      const eventTime = new Date(latestMs >= nowMs ? latestMs + 1 : nowMs).toISOString();
      recordEvent.run(randomUUID(), id, previous?.status ?? mirroredStatus, status ?? 'ats-unknown',
        AD_TO_TEXT_BOARD_SOURCE, 'Accepted campaign snapshot', eventTime);
    }

    writeCard('epic', 'Campaign', 'Campaign owner', parentStatus,
      PARENT_STATUS.has(event.status) ? event.status : 'Reconcile campaign status');

    const pageRows = event.pageTaskId
      ? existingSkill6PageTask(db,companyId,workspaceId,event.runId)
      : [];
    const pageTask = pageRows[0];
    const reusePage = pageRows.length===1 && pageTask?.id===event.pageTaskId && (pageTask.parent_task_id === null || pageTask.parent_task_id === parentId);
    if (reusePage) {
      db.prepare('UPDATE tasks SET parent_task_id = ? WHERE id = ? AND parent_task_id IS NULL')
        .run(parentId, pageTask.id);
      const priorPageId = projectionId([groupId, 'page']);
      db.prepare('UPDATE tasks SET archived_at = ? WHERE id = ? AND source = ? AND workspace_id = ? AND campaign_id = ? AND archived_at IS NULL')
        .run(now, priorPageId, AD_TO_TEXT_BOARD_SOURCE, workspaceId, groupId);
    }
    for (const [stage, [label, role]] of Object.entries(STAGES)) {
      if (stage === 'page' && reusePage) continue;
      const state = event.stages[stage] ?? 'waiting';
      writeCard(stage, label, role, STAGE_STATUS.get(state) ?? null,
        STAGE_STATUS.has(state) ? state : 'Reconcile stage status');
    }
  })();
}
