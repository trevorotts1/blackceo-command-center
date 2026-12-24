import { AD_TO_TEXT_BOARD_SOURCE } from '@/lib/board-sources';
import { visibleAdToTextWorkspace } from '@/lib/ad-to-text/board-access';
import { noteReassignment } from '@/lib/routing/corrections';
import { validateExecutionCompletion, completeExecution, linkDeliverableToExecution } from '@/lib/execution-attempts';
import { assignmentCompany, assertAgentCompany, assertAssignableAgent, assertTaskCompany, TaskAgentAccessError } from '@/lib/task-agent-assignment';
import { NextRequest, NextResponse } from 'next/server';
import { resolveTenantContext } from '@/lib/auth/tenant-context';
import { v4 as uuidv4 } from 'uuid';
import { queryOne, run, queryAll, getDb } from '@/lib/db';
import {
  assertArchivedBeforeHardDelete,
  HardDeleteWithoutArchiveError,
  hardDeleteRefusedResponseBody,
} from '@/lib/delete-guard';
import { broadcast } from '@/lib/events';
import { getMissionControlUrl } from '@/lib/config';
import { UpdateTaskSchema } from '@/lib/validation';
import { isBlankAsk } from '@/lib/blocked-ask';
import type { Task, UpdateTaskRequest, Agent, TaskDeliverable } from '@/lib/types';
import { checkTriad, getBestSOPForTask } from '@/lib/sops';
import { proposeDraftFromTask } from '@/lib/sop-learning';
import { runQCOnReview } from '@/lib/qc-scorer';
import { selectPersonaForTask, buildPersonaReason } from '@/lib/persona-selector';
import { recordPersonaCompletions, resolveTaskDepartmentName } from '@/lib/tasks';
import { recordBlockEvent } from '@/lib/block-events';
import { canonicalDeptSlug } from '@/lib/routing/canonical-slug';
import { collectCompletionEvidence, noEvidenceMessage } from '@/lib/completion-evidence';
import { notifyOwner } from '@/lib/notify';
import { notifyOwnerAssigned, notifyOwnerDone } from '@/lib/owner-reports';
import { evaluatePresentationsCompletionGate, ledgerDoneForTask, PROCESS_CERTIFICATE_SHA_RE } from '@/lib/presentations-cert-gate';
import { loadTaskRow } from '@/lib/board/task-row-projection';
import { transition, TransitionError, type LifecycleState, LEGAL_TRANSITIONS, getArtifactDirLastActivity } from '@/lib/task-lifecycle';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

// GET /api/tasks/[id] - Get a single task
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    // A41 — the ONE shared projection (src/lib/board/task-row-projection.ts).
    // This GET previously hand-rolled a SMALLER row shape than the board list:
    // it joined the same model_registry columns but never attached
    // subtask_personas or blend_confirm_state, so the task-detail modal and the
    // board card disagreed about the same task. It now serves byte-identical
    // row keys — including provider_truth (preparation/execution state) and the
    // guarded blend-confirm column — differing only by the two fields that are
    // meaningful for a single open task and not for a board of them.
    const projected = loadTaskRow(id);

    if (!projected) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }

    if (projected.source === AD_TO_TEXT_BOARD_SOURCE) {
      const owner = await visibleAdToTextWorkspace(request);
      const workspace = owner && queryOne<{ id: string }>(
        'SELECT id FROM workspaces WHERE id = ? AND company_id = ? AND archived_at IS NULL',
        [projected.workspace_id, owner.companyId],
      );
      if (!owner || !workspace || owner.workspaceId !== projected.workspace_id) {
        return NextResponse.json({ error: 'Task not found' }, { status: 404 });
      }
    }

    // TICKET 5a (L-09): read-side heartbeat proxy — most recent mtime under
    // this task's artifact directory, independent of tasks.status. Lets a
    // status check show "actively rendering" even when the board's own status
    // column is stale/frozen (the exact divergence L-09 proved cost ~40
    // minutes of false reassurance). null means no signal available, not
    // "confirmed inactive" — callers must not treat it as a negative proof.
    const withMismatch: Task = {
      ...projected,
      last_activity_at: getArtifactDirLastActivity(id),
    };

    return NextResponse.json(withMismatch);
  } catch (error) {
    console.error('Failed to fetch task:', error);
    return NextResponse.json({ error: 'Failed to fetch task' }, { status: 500 });
  }
}

/** A genuine person: a verified tenant session (cookie grant or Cloudflare Access JWT), not the shared MC_API_TOKEN bearer (`operator:api`) that agents and scripts use. */
async function isHumanSession(request: NextRequest): Promise<boolean> {
  try { return (await resolveTenantContext(request)).subject !== 'operator:api'; } catch { return false; }
}

// PATCH /api/tasks/[id] - Update a task
export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;

    // ── Trust-boundary operator identity (INGEST-11) ─────────────────────────
    // Cloudflare Access injects `Cf-Access-Authenticated-User-Email` ONLY after
    // it has verified the operator's SSO identity at the edge. We derive the
    // approving human's identity from that verified header — NEVER from a payload
    // field (updated_by_agent_id) nor a bare, forgeable `x-operator-email`.
    //
    // CROSS-LANE DEPENDENCY (L6 · src/middleware.ts): the middleware MUST strip
    // any inbound copy of the `Cf-Access-*` headers from external callers at the
    // trust boundary, so a request that did NOT traverse Cloudflare Access cannot
    // forge this identity. This route consumes the boundary-guaranteed value.
    const cfAccessEmail =
      request.headers.get('cf-access-authenticated-user-email')?.trim() || null;

    const body: UpdateTaskRequest & { updated_by_agent_id?: string } = await request.json();

    // Validate input with Zod
    const validation = UpdateTaskSchema.safeParse(body);
    if (!validation.success) {
      return NextResponse.json(
        { error: 'Validation failed', details: validation.error.issues },
        { status: 400 }
      );
    }

    const validatedData = validation.data;

    // Resolve authority before status checks or any writes. Both slug and UUID
    // references must name real agents in this task's exact company.
    const agentCompanyId = validatedData.assigned_agent_id !== undefined || validatedData.updated_by_agent_id !== undefined
      ? await assignmentCompany(request) : undefined;
    if (agentCompanyId) {
      assertTaskCompany(getDb(), id, agentCompanyId);
      assertAgentCompany(getDb(), validatedData.assigned_agent_id, agentCompanyId);
      assertAgentCompany(getDb(), validatedData.updated_by_agent_id, agentCompanyId);
    }

    const existing = queryOne<Task>('SELECT * FROM tasks WHERE id = ?', [id]);
    if (!existing) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }
    if (existing.source === AD_TO_TEXT_BOARD_SOURCE) {
      return NextResponse.json({ error: 'Open Ad to Text System to manage this campaign.' }, { status: 409 });
    }
    // Only a CHANGED assignee needs a live card: a save that repeats the old one still goes through.
    if (agentCompanyId && validatedData.assigned_agent_id !== existing.assigned_agent_id) {
      assertAssignableAgent(getDb(), validatedData.assigned_agent_id, agentCompanyId);
    }

    if (validatedData.status === 'review') {
      const identityError = validateExecutionCompletion(id, {executionId:validatedData.execution_id});
      if (identityError) return NextResponse.json({error:identityError}, {status:409});
    }

    const updates: string[] = [];
    const values: unknown[] = [];
    const now = new Date().toISOString();
    let u035StatusTarget: LifecycleState | null = null;
    let actingAgentId: string | null = null;
    let actorName: string | null = null;

    // Workflow enforcement for agent-initiated approvals (review → done gate).
    //
    // The approving authority is the ITEM'S OWN DEPARTMENT QC agent
    // (role_type='qc', workspace_id matches the task's workspace). This
    // implements the per-department QC model: the Marketing QC Specialist
    // gates marketing tasks, the Sales QC Specialist gates sales tasks, etc.
    //
    // Fallback hierarchy (in order):
    //   1. Task's dept QC agent (role_type='qc' in the task's workspace)
    //   2. Any master agent in the task's workspace (dept head approval)
    //   3. Any global master agent (last resort, keeps legacy behavior)
    //
    // INDEPENDENT QC (v4.45.0): the builder may NEVER advance its own task out
    // of `review`. The independent auto-scorer (runQCOnReview) is the sole
    // authority that scores + advances review→done; it runs as the SYSTEM
    // (no updated_by_agent_id), so it is never affected by this guard. A
    // builder PATCHing its own task to `done` — even if it also holds
    // role_type='qc' — is a self-grade conflict of interest and is rejected
    // with 403. This kills the builder self-grade bypass at the gate.
    //
    // Human review → done approvals (no updated_by_agent_id) are NO LONGER
    // auto-trusted (INGEST-11): they MUST carry a verified Cloudflare Access
    // identity. This guard rejects an anonymous scripted "human" that simply
    // omits updated_by_agent_id; a genuine operator authenticated through CF
    // Access carries Cf-Access-Authenticated-User-Email and passes — its value
    // is recorded as the approver in the audit trail below.
    // ── COMPLETION-EVIDENCE GATE (T0-01) ─────────────────────────────────────
    // FIRST, and deliberately NOT conditioned on `existing.status === 'review'`.
    //
    // Every other done-gate in this route carries that condition, which made
    // them all no-ops for any other source status: a bare
    // `PATCH {"status":"done"}` on an in_progress / backlog / blocked card
    // skipped the authority check, the self-grade check and the QC check alike,
    // and fell straight through to this route's own raw status write further
    // below. This route does not route through transition(), so it does not
    // inherit that helper's completion-evidence precondition either — the check
    // has to be made here, and it has to cover every source status.
    //
    // Existence only. Whether the deliverable is GOOD is QC's judgement; whether
    // one exists at all is not a judgement, and it is the fact a durable
    // completion record asserts.
    if (validatedData.status === 'done' && existing.status !== 'done') {
      const completion = collectCompletionEvidence(id);
      if (!completion.hasEvidence) {
        return NextResponse.json(
          {
            error: 'Forbidden: cannot mark a task done with no completion evidence.',
            hint: noEvidenceMessage(id, completion),
          },
          { status: 403 },
        );
      }
    }

    // U32a (R43): the signed producer's one ledger sync is the exception — a
    // `build_deck` card bound to a run folder whose ledger says done (every
    // unit done, its file on disk) may be closed by that sync, which carries
    // bearer/HMAC (verified at the trust boundary) but no CF identity, no
    // agent id, no certificate and no QC row. Any other review card still
    // needs a verified human identity or an approving agent below.
    const ledgerSyncOwnsCard =
      validatedData.status === 'done' &&
      existing.status === 'review' &&
      !validatedData.updated_by_agent_id &&
      !cfAccessEmail &&
      String(existing.source ?? '').trim().toLowerCase() === 'build_deck' &&
      ledgerDoneForTask(id);

    if (
      validatedData.status === 'done' &&
      existing.status === 'review' &&
      !validatedData.updated_by_agent_id &&
      !cfAccessEmail &&
      !ledgerSyncOwnsCard
    ) {
      return NextResponse.json(
        {
          error: 'Forbidden: review → done requires a verified operator identity.',
          hint:
            'A human approval must arrive through Cloudflare Access (which sets a ' +
            'verified Cf-Access-Authenticated-User-Email at the trust boundary). An ' +
            'agent approval must set updated_by_agent_id to the department QC ' +
            'Specialist or a master agent. review → done is otherwise decided only ' +
            'by the independent QC auto-scorer (runQCOnReview).',
        },
        { status: 403 },
      );
    }

    // ── AGENT-PROMOTION GATE (T0-42) ─────────────────────────────────────────
    // Widened from `existing.status === 'review'` to every non-done source
    // status. An agent that PATCHed backlog→done or in_progress→done previously
    // met NONE of the checks below — not the authority check, not the
    // self-grade check. Requiring `review` as the source was itself the bypass:
    // it let an agent skip the gate by skipping the state the gate watched.
    if (validatedData.status === 'done' && existing.status !== 'done' && validatedData.updated_by_agent_id) {
      const updatingAgent = queryOne<Agent & { role_type?: string }>(
        'SELECT id, is_master, role_type, workspace_id FROM agents WHERE id = ?',
        [validatedData.updated_by_agent_id]
      );

      if (!updatingAgent) {
        return NextResponse.json(
          { error: 'Forbidden: updating agent not found' },
          { status: 403 }
        );
      }

      // ── INDEPENDENT-QC GUARD: kill the builder self-grade ────────────────
      // The task's own builder (assigned_agent_id OR created_by_agent_id)
      // cannot grade its own work. Independent QC means a SEPARATE authority
      // scores the deliverable. The system-run auto-scorer carries no
      // updated_by_agent_id and is unaffected.
      const isOwnBuilder =
        validatedData.updated_by_agent_id === existing.assigned_agent_id ||
        validatedData.updated_by_agent_id === existing.created_by_agent_id;
      if (isOwnBuilder) {
        return NextResponse.json(
          {
            error: 'Forbidden: the task\'s own builder cannot grade or approve its own work (self-grade bypass blocked)',
            hint: 'review→done is decided ONLY by the independent QC auto-scorer (runQCOnReview) or a SEPARATE department QC Specialist / master agent. The builder must PATCH {"status":"review"} and let independent QC score it.',
          },
          { status: 403 }
        );
      }
      // ── End INDEPENDENT-QC GUARD ─────────────────────────────────────────

      // Check if the updating agent is the dept's QC specialist (primary path)
      const isQCSpecialist = updatingAgent.role_type === 'qc';

      // Check if the updating agent is a master agent in this workspace (dept head)
      const isMasterInWorkspace = updatingAgent.is_master &&
        (updatingAgent.workspace_id === existing.workspace_id ||
         updatingAgent.workspace_id === existing.department);

      // Check if the updating agent is a global master (legacy fallback)
      const isGlobalMaster = updatingAgent.is_master;

      // Verify the QC agent actually belongs to this task's department
      // (prevents a Marketing QC agent from approving Sales tasks)
      let isAuthorizedQC = false;
      if (isQCSpecialist) {
        isAuthorizedQC =
          updatingAgent.workspace_id === existing.workspace_id ||
          updatingAgent.workspace_id === existing.department;
      }

      // Also check: is there a dept QC agent registered? If so, only that agent
      // (or a master) can approve. If no QC agent is registered yet (fresh
      // install before migration 060), fall back to master-agent check only.
      let hasDeptQCAgent = false;
      try {
        // Guard: role_type column must exist
        const colCheck = queryOne<{ role_type: string }>(
          "SELECT role_type FROM agents WHERE workspace_id = ? AND role_type = 'qc' LIMIT 1",
          [existing.workspace_id ?? 'default']
        );
        hasDeptQCAgent = !!colCheck;
      } catch {
        // Pre-migration-060 DB: no role_type column → hasDeptQCAgent stays false
      }

      const approved = hasDeptQCAgent
        ? isAuthorizedQC || isMasterInWorkspace || isGlobalMaster
        // Pre-QC-migration (pre-060) fallback: a legit DEPT master must be able
        // to approve too, not only a global master (INGEST-12).
        : isMasterInWorkspace || isGlobalMaster;

      if (!approved) {
        return NextResponse.json(
          {
            error: 'Forbidden: only the department QC Specialist (or a master agent) can approve tasks from review',
            hint: hasDeptQCAgent
              ? `The QC agent for this task's department must approve it. Use the auto-QC scorer (runQCOnReview) or assign the approval to the dept QC agent.`
              : 'No QC agent seeded yet for this department. Run migration 060 or seed a role_type=qc agent.'
          },
          { status: 403 }
        );
      }

      // ── SCORE-ON-RECORD GATE (T0-42) ───────────────────────────────────────
      // Being the right agent is authorisation, not evaluation. Every check
      // above answers "may this caller approve?" and none answered "was this
      // work ever actually judged?" — so a master agent could promote a task to
      // done, and write a durable task_completed event, with no score in
      // existence anywhere. Authority was standing in for assessment.
      //
      // `task_qc_results` is the right source of truth: in production code only
      // runQCOnReview writes it (src/lib/qc-scorer.ts), so a row here is the
      // INDEPENDENT judge's verdict and can never be a builder's self-report —
      // the PATCH schema accepts no qc_score field, by design.
      //
      // scoring_path='llm' is required because 'heuristic' and 'no-criteria'
      // are the scorer's two ways of saying "I could not really judge this"
      // (no judge key; no SOP criteria). Accepting them here would re-admit
      // exactly the default-pass this fix exists to remove. A card parked that
      // way is not stuck: it goes to a human through POST /api/tasks/[id]/promote,
      // which is the purpose-built lane for it.
      const qcVerdict = queryOne<{ score: number; passed: number }>(
        `SELECT score, passed FROM task_qc_results
         WHERE task_id = ? AND scoring_path = 'llm'
         ORDER BY scored_at DESC LIMIT 1`,
        [id],
      );
      if (!qcVerdict || qcVerdict.passed !== 1) {
        return NextResponse.json(
          {
            error: 'Forbidden: cannot approve a task that has no passing independent QC score on record.',
            hint: qcVerdict
              ? `The most recent independent QC score for this task is ${qcVerdict.score.toFixed(1)}/10 (FAIL). ` +
                'An approving agent may not override a failing judgement — return the task for rework.'
              : 'No independent QC score exists for this task. Move it to `review` so the QC auto-scorer ' +
                '(runQCOnReview) judges the deliverable, or use POST /api/tasks/[id]/promote if QC parked ' +
                'the card for a human because no judge is configured.',
          },
          { status: 403 },
        );
      }
    }

    // ── Blocked-column gate (N36 / SOP-01-Blocked-vs-Return) ─────────────────
    // Parallel to the Triad gate (backlog → out) and QC-authority gate (review → done).
    // When an agent tries to set status=blocked, ALL conditions must hold:
    //   1. blocked_reason is one of {decision,approval,credential,payment}
    //   2. blocked_on_human is "owner" or "operator"
    //   3. ask is a non-empty string
    //   4. The requesting agent is the master orchestrator (is_master = 1)
    //
    // User-initiated moves (no updated_by_agent_id) are allowed so operators can
    // manually park a card -- but they MUST still supply the three required fields.
    //
    // Worker agents must call POST /api/tasks/[id]/return-to-orchestrator instead.
    if (validatedData.status === 'blocked') {
      const { blocked_reason, blocked_on_human, ask } = validatedData as typeof validatedData & {
        blocked_reason?: string | null;
        blocked_on_human?: string | null;
        ask?: string | null;
      };
      const missingBlockedFields: string[] = [];
      if (!blocked_reason) missingBlockedFields.push('blocked_reason');
      if (!blocked_on_human) missingBlockedFields.push('blocked_on_human');
      // isBlankAsk (src/lib/blocked-ask.ts) is the ONE definition of "no ask":
      // NULL, whitespace-only, OR a rendered placeholder like "(no ask specified)".
      // The previous `!ask || ask.trim().length === 0` accepted the placeholder as
      // a real ask — a blocked task whose ask literally reads "(no ask specified)"
      // is exactly as unanswerable as one with no ask at all.
      if (isBlankAsk(ask)) missingBlockedFields.push('ask');

      if (missingBlockedFields.length > 0) {
        return NextResponse.json(
          {
            error: 'Blocked requires a human-only reason',
            missing: missingBlockedFields,
            message: `Cannot set status=blocked without: ${missingBlockedFields.join(', ')}. ` +
              `The Blocked column is ONLY for tasks waiting on a human action (decision, approval, credential, or payment). ` +
              `If your task hit an error or needs re-routing, call POST /api/tasks/${id}/return-to-orchestrator instead.`,
            hint: 'blocked_reason must be one of: decision, approval, credential, payment. blocked_on_human must be "owner" or "operator". ask must be a one-line string stating exactly what the human must do.',
          },
          { status: 400 },
        );
      }

      // Authority check: only master agents may set blocked via the API.
      // Human operators (UI drag-drop) bypass this by not supplying updated_by_agent_id.
      if (validatedData.updated_by_agent_id) {
        const blockingAgent = queryOne<Pick<Agent, 'id' | 'is_master'>>(
          'SELECT id, is_master FROM agents WHERE id = ?',
          [validatedData.updated_by_agent_id],
        );
        if (!blockingAgent?.is_master) {
          return NextResponse.json(
            {
              error: 'Forbidden: only the Master Orchestrator may set status=blocked',
              hint: 'Worker agents must call POST /api/tasks/{id}/return-to-orchestrator with a structured handback instead of setting status=blocked directly.',
            },
            { status: 403 },
          );
        }
      }
    }

    if (validatedData.title !== undefined) {
      updates.push('title = ?');
      values.push(validatedData.title);
    }

    // U034: `note` — a timestamped audit line appended to description, mirroring
    // POST /api/tasks/{id}/status (status/route.ts:344-353). Capped so an append
    // loop cannot breach description's own 10,000-char schema limit; the OLDEST
    // text is what gets trimmed, because the newest line is the one a reviewer needs.
    const u034Note =
      typeof (validatedData as unknown as { note?: string }).note === 'string' &&
      (validatedData as unknown as { note?: string }).note!.trim()
        ? (validatedData as unknown as { note?: string }).note!.trim()
        : null;
    if (u034Note) {
      const phaseTag = (validatedData as unknown as { phase_id?: string }).phase_id
        ? ` phase=${(validatedData as unknown as { phase_id?: string }).phase_id}`
        : '';
      const noteLine = `[${validatedData.status ?? existing.status} @ ${now}${phaseTag}] ${u034Note}`;
      const base = validatedData.description !== undefined
        ? (validatedData.description || '')
        : (existing.description ?? '');
      const joined = base ? `${base}\n\n${noteLine}` : noteLine;
      const MAX_DESCRIPTION = 10000;
      (validatedData as unknown as Record<string, unknown>).description =
        joined.length <= MAX_DESCRIPTION ? joined : joined.slice(joined.length - MAX_DESCRIPTION);
    }

    if (validatedData.description !== undefined) {
      updates.push('description = ?');
      values.push(validatedData.description);
    }
    if (validatedData.priority !== undefined) {
      updates.push('priority = ?');
      values.push(validatedData.priority);
    }
    if (validatedData.due_date !== undefined) {
      updates.push('due_date = ?');
      values.push(validatedData.due_date);
    }
    if (validatedData.sop_id !== undefined) {
      updates.push('sop_id = ?');
      values.push(validatedData.sop_id);
    }
    if (validatedData.sop_step_progress !== undefined) {
      updates.push('sop_step_progress = ?');
      values.push(validatedData.sop_step_progress);
    }
    // WFC P-02 / F-18 — the detail modal's Department picker. Only written when
    // the key is actually present; null clears it back to "route automatically".
    // The SAME one rule as create (resolveTaskDepartmentName): a live client
    // workspace with that exact slug wins, a one-team department resolves to its
    // team, any other ten-department name is cleared so no task ever carries it.
    if (validatedData.department !== undefined) {
      const editCompanyId = (existing as Task & { company_id?: string | null }).company_id
        ?? queryOne<{ company_id: string | null }>(
          'SELECT company_id FROM workspaces WHERE id = ?',
          [(existing as Task).workspace_id ?? ''],
        )?.company_id
        ?? null;
      const departmentName = resolveTaskDepartmentName(validatedData.department, editCompanyId, 'clear');
      updates.push('department = ?');
      values.push(departmentName.department ?? null);
    }

    // Blocked fields (migration 071): persist when setting status=blocked.
    // Clear them when leaving blocked (transitioning to any other status).
    const newStatus = validatedData.status;
    const leavingBlocked = existing.status === 'blocked' && newStatus !== undefined && newStatus !== 'blocked';
    const enteringBlocked = newStatus === 'blocked';

    const blockedPayload = validatedData as typeof validatedData & {
      blocked_reason?: string | null;
      blocked_on_human?: string | null;
      ask?: string | null;
    };
    if (enteringBlocked) {
      if (blockedPayload.blocked_reason !== undefined) {
        updates.push('blocked_reason = ?');
        values.push(blockedPayload.blocked_reason);
      }
      if (blockedPayload.blocked_on_human !== undefined) {
        updates.push('blocked_on_human = ?');
        values.push(blockedPayload.blocked_on_human);
      }
      if (blockedPayload.ask !== undefined) {
        updates.push('ask = ?');
        values.push(blockedPayload.ask);
      }
    } else if (leavingBlocked) {
      // Clear blocked fields when the card moves out of Blocked.
      updates.push('blocked_reason = ?', 'blocked_on_human = ?', 'ask = ?');
      values.push(null, null, null);
      // B3: also clear the SYSTEM block-metadata columns the stuck-in-progress
      // sweep / recordDispatchFailure write (block_reason / block_needs /
      // block_audience). Leaving them populated made an unblocked card still read
      // as SYSTEM-blocked on the board and in audience routing. Cleared in the
      // SAME UPDATE so the unblock is atomic.
      updates.push('block_reason = ?', 'block_needs = ?', 'block_audience = ?');
      values.push(null, null, null);
      // NO-SILENT-STOP: release the stop-notice claim too. Left set, it made
      // blocked_notice_sent_at a once-per-card flag, so the NEXT permanent stop
      // on this card would find the claim already taken and say nothing.
      updates.push('blocked_notice_sent_at = ?');
      values.push(null);
    }

    // Track if we need to dispatch task
    let shouldDispatch = false;

    // Handle status change
    if (validatedData.status !== undefined && validatedData.status !== existing.status) {
      // Triad Rule gate: leaving backlog requires description + valid SOP + valid persona.
      // Evaluated against the POST-merge state (incoming sop_id beats existing).
      if (existing.status === 'backlog' && validatedData.status !== 'backlog') {
        const merged = {
          description: validatedData.description !== undefined ? validatedData.description : existing.description,
          sop_id: validatedData.sop_id !== undefined ? validatedData.sop_id : (existing as Task).sop_id,
          persona_id: (existing as Task).persona_id,
        };
        let missing = checkTriad(merged).missing;

        // G10-TRIAD-PERSONA-RESOLVE: persona/SOP are async best-effort at create
        // time; if the pin had not landed yet, a NULL persona_id/sop_id here would
        // hard-bounce a 400 and the human drag would silently revert. Instead of
        // bouncing, AUTO-RESOLVE the missing piece in-band (trigger SOP match +
        // persona selection), persist it, then re-check. Bounded single attempt
        // each — one in-process SOP match + at most one python selector spawn (its
        // own 30s timeout); no retry storm, no cron, no furnace.
        if (missing.length > 0) {
          const triadNow = new Date().toISOString();
          const triadDept =
            canonicalDeptSlug((existing as Task).department || '') ||
            (existing as Task).department ||
            null;

          if (missing.includes('sop_id')) {
            try {
              const best = await getBestSOPForTask({
                title: validatedData.title !== undefined ? validatedData.title : existing.title,
                description: merged.description ?? undefined,
                department: triadDept ?? undefined,
                workspace_id: (existing as Task).workspace_id ?? undefined,
              });
              if (best) {
                run('UPDATE tasks SET sop_id = ?, updated_at = ? WHERE id = ?', [best.id, triadNow, id]);
                merged.sop_id = best.id;
              }
            } catch (err) {
              console.warn('[tasks PATCH] Triad SOP auto-resolve failed (non-fatal):', (err as Error).message);
            }
          }

          if (missing.includes('persona_id')) {
            try {
              const personaTitle = validatedData.title !== undefined ? validatedData.title : existing.title;
              const personaDesc = `${personaTitle}${merged.description ? `. ${merged.description}` : ''}`.trim();
              const persona = await selectPersonaForTask(id, personaDesc, triadDept);
              if (persona && persona.persona_id && !persona.no_persona_required) {
                run(
                  `UPDATE tasks
                      SET persona_id = ?, persona_name = ?, persona_mode = ?,
                          persona_score = ?, persona_version = ?, persona_selected_at = ?, updated_at = ?
                    WHERE id = ?`,
                  [
                    persona.persona_id,
                    persona.persona_name,
                    persona.interaction_mode,
                    persona.score ?? null,
                    persona.persona_version ?? 1,
                    triadNow,
                    triadNow,
                    id,
                  ],
                );
                merged.persona_id = persona.persona_id;
                // P2-02 — store the one-sentence WHY alongside the pin (best-effort,
                // column-guarded so a pre-099 box never fails the Triad resolve).
                try {
                  const reason = buildPersonaReason(persona);
                  if (reason) run(`UPDATE tasks SET persona_reason = ? WHERE id = ?`, [reason, id]);
                } catch {
                  // persona_reason is additive telemetry — never block the pin.
                }
              }
            } catch (err) {
              console.warn('[tasks PATCH] Triad persona auto-resolve failed (non-fatal):', (err as Error).message);
            }
          }

          // Re-evaluate against the freshly-resolved state.
          missing = checkTriad(merged).missing;
        }

        if (missing.length > 0) {
          // Auto-draft: when the ONLY/also-missing piece is the SOP, turn the
          // block into a pre-filled DRAFT proposal the dept head can approve,
          // instead of just bouncing a 400 with nothing to act on. Best-effort
          // and idempotent (one pending draft per task) — a failure here must
          // never change the gate's behavior, so we swallow and still 400.
          let sop_draft_proposal_id: string | null = null;
          if (missing.includes('sop_id')) {
            try {
              const draft = proposeDraftFromTask({
                task_id: id,
                title: validatedData.title !== undefined ? validatedData.title : existing.title,
                description: merged.description,
                department: (existing as Task).department || (existing as Task).workspace_id || null,
                persona_id: merged.persona_id,
              });
              sop_draft_proposal_id = draft.proposal_id;
            } catch (err) {
              console.warn('[tasks PATCH] Triad auto-draft skipped:', (err as Error).message);
            }
          }
          return NextResponse.json(
            {
              error: 'Triad incomplete',
              missing,
              task_id: id,
              sop_draft_proposal_id,
              message: `Cannot leave backlog. Missing: ${missing.join(', ')}. The Triad Rule requires a description, a SOP, and a persona before a task can start.${
                sop_draft_proposal_id ? ' A draft SOP was prepared for review at /sops/proposals.' : ''
              }`,
            },
            { status: 400 }
          );
        }
      }

      // ── FIX C v2 — PRESENTATIONS NO-SKIP PROOF GATE (matching; supersedes v4.56.0 v1) ──
      // v4.56.0 shipped a v1 PRESENCE-only check and explicitly deferred
      // "verification against a stored certificate hash" to v2. This IS that v2:
      // the presented cert is MATCHED against the one registered on the task
      // (tasks.process_certificate_sha, migration 080) — anti-spoof — and a newly
      // presented cert is persisted as the certificate of record. Presence is still
      // required (no regression vs v1). The decision is the pure, unit-tested
      // evaluatePresentationsDoneGate(); failures keep the v1 422 + requires_* contract.
      // U031: transition() now enforces REGISTRATION for every opt-in caller
      // (task-lifecycle.ts checkPreconditions). This block remains the ONLY place a
      // PRESENTED certificate is matched and persisted — do not delete it as a duplicate.
      //
      // PRES-022: as of the verification-receipt registry, the presented digest is
      // also matched against the ACTIVE receipt's identifier and the move to done
      // additionally requires VERIFIED, CURRENT completion proof
      // (evaluatePresentationsCompletionGate composes both legs in ONE gate —
      // the same gate every other status-changing path consumes).
      {
        const certGate = evaluatePresentationsCompletionGate({
          taskId: id,
          department: (existing as Task).department,
          currentStatus: existing.status,
          targetStatus: validatedData.status,
          storedCert: (existing as Task).process_certificate_sha,
          providedCert: (validatedData as typeof validatedData & {
            process_certificate_sha?: string | null;
          }).process_certificate_sha,
        });
        if (certGate.applies && !certGate.ok) {
          return NextResponse.json(
            {
              error: certGate.error,
              code: certGate.code,
              requires_process_certificate: true,
              remediation: certGate.remediation,
            },
            { status: 422 },
          );
        }
        if (certGate.applies && certGate.ok && certGate.persistCert) {
          // U033 (audit E3): persistCert can now only ever be a value that passed
          // PROCESS_CERTIFICATE_SHA_RE inside normCert -- an unvalidated string is
          // normalised to null and never reaches here. The belt-and-braces re-test is
          // deliberate: this is the ONLY write into the anti-spoof slot (flushed by the
          // single UPDATE below), and a value written here is trusted forever by every
          // later comparison. A junk value stored here does not merely spoof one
          // transition, it makes the card PERMANENTLY unreachable to `done` (stored +
          // any provided -> 422 mismatch; stored + none -> 422 required).
          if (!PROCESS_CERTIFICATE_SHA_RE.test(certGate.persistCert)) {
            console.error(
              '[tasks PATCH] U033 invariant violated: gate returned a persistCert that is not a sha256 digest -- refusing to write it.',
            );
            return NextResponse.json(
              {
                error: 'Internal error: refusing to register an unverified process certificate.',
                code: 'process_certificate_invalid',
              },
              { status: 500 },
            );
          }
          updates.push('process_certificate_sha = ?');
          values.push(certGate.persistCert);
        }
      }
      // ── End presentations no-skip proof gate ────────────────────────────────────────────

      // U035 (audit E5): route status through transition() — see unit card.
      u035StatusTarget = validatedData.status as LifecycleState;

      // Auto-dispatch when moving to in_progress with an assigned agent
      if (validatedData.status === 'in_progress' && existing.assigned_agent_id) {
        shouldDispatch = true;
      }

      // ── Provenance (INGEST-14): resolve the actor ONCE and stamp it on BOTH
      // the events row (agent_id) AND the task_history row (changed_by_agent_id
      // + agent_name) so the two audit sinks never diverge. For a human
      // review → done approval with no agent id, the verified CF-Access operator
      // email (INGEST-11) is the approver of record. The canonical consolidation
      // is the shared transition() (task-lifecycle.ts, owned by L3): this route,
      // the status route, and the return-to-orchestrator route should all funnel
      // through it — see integrator note.
      // MR-29: do NOT fall back to assigned_agent_id when updated_by_agent_id
      // is absent — a UI drag without a verified agent identity is a human
      // operator action. Falling back to the task's own agent would misattribute
      // the move and make the audit trail say the agent moved its own card.
      actingAgentId = validatedData.updated_by_agent_id || null;
      actorName = null;
      if (!validatedData.updated_by_agent_id && cfAccessEmail) {
        actorName = cfAccessEmail; // verified human operator (INGEST-11)
      } else if (actingAgentId) {
        const a = queryOne<Agent>('SELECT name FROM agents WHERE id = ?', [actingAgentId]);
        actorName = a?.name ?? null;
      }
      // ── OWNER NOTIFICATION (DONE — manual/QC-agent approval) ───────────
      // transition() fires notifyOwnerDone for -> done; no fallback needed
      // since ILLEGAL_TRANSITION now returns 409 instead of falling through.
      // ── End OWNER NOTIFICATION (DONE — manual/QC-agent approval) ────────

      // Append to task_history (migration 027) so /api/performance can
      // compute durations + agent attribution per transition. Best-effort:
      // older DBs without the table won't have this row.
      try {
        // Reuse the single actor resolution stamped on the events row above so
        // the two audit sinks agree on WHO performed the transition (INGEST-14).
        run(
          `INSERT INTO task_history (id, task_id, status_from, status_to, changed_at, changed_by_agent_id, agent_name)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
          [uuidv4(), id, existing.status, validatedData.status, now, actingAgentId, actorName]
        );
      } catch (err) {
        // task_history table missing on older DBs — just log and move on.
        console.warn('[tasks PATCH] task_history append skipped:', (err as Error).message);
      }
    }

    // Handle assignment change
    if (validatedData.assigned_agent_id !== undefined && validatedData.assigned_agent_id !== existing.assigned_agent_id) {
      updates.push('assigned_agent_id = ?');
      values.push(validatedData.assigned_agent_id);

      if (validatedData.assigned_agent_id) {
        const agent = queryOne<Agent>('SELECT name FROM agents WHERE id = ?', [validatedData.assigned_agent_id]);
        if (agent) {
          // Auto-dispatch if already in in_progress status or being moved to in_progress now
          if (existing.status === 'in_progress' || validatedData.status === 'in_progress') {
            shouldDispatch = true;
          }
        }
      }
    }

    // ── U034 producer fields, RESTORED 2026-07-29 ────────────────────────────
    // Declared HERE, before the empty-updates guard, so a PATCH carrying only
    // these fields still reaches the persistence blocks below. Landed in
    // 8cc525c; dropped when a parallel U035 branch (forked from base-d07, not
    // from U034's merge) rewrote this same PATCH function. The USAGES survived,
    // so every PATCH reaching `if (u034Url)` threw
    // `ReferenceError: u034Url is not defined`, was swallowed by the route's
    // catch-all, and returned a bare 500.
    const u034Url = (validatedData as unknown as { deliverable_url?: string }).deliverable_url;
    const u034Qc = (validatedData as unknown as { qc_scores?: Record<string, unknown> }).qc_scores;

    // U035: nothing-to-do check accounts for a status-only payload (status lives
    // in transition(), so it contributes no entry to `updates`).
    // U034: ...and for a payload carrying only the four producer fields.
    if (updates.length === 0 && u035StatusTarget === null && !u034Url && !u034Qc) {
      return NextResponse.json({ error: 'No updates provided' }, { status: 400 });
    }

    // ── U034 deliverable_url register — BEFORE the status transition ───────
    // FIX 25's review-evidence gate (transition()->checkPreconditions) requires a
    // registered, reachable deliverable to exist when a move to review is checked.
    // The producer protocol (cc_board.py) PATCHes {status:'review', deliverable_url}
    // as a single request, so the row MUST exist before transition() runs —
    // materializing it after the status block left the gate nothing to find (422).
    if (u034Url) {
      try {
        const dup = queryOne<{ id: string }>(
          'SELECT id FROM task_deliverables WHERE task_id = ? AND path = ?',
          [id, u034Url],
        );
        // The row is attributed to the CURRENT attempt either way: a
        // re-execution PATCHing the same URL is claiming it for ITS attempt,
        // and the persona artifact-snapshot gate reads that attribution.
        const deliverableId = dup?.id ?? uuidv4();
        if (!dup) {
          run(
            `INSERT INTO task_deliverables
               (id, task_id, deliverable_type, title, path, created_at)
             VALUES (?, ?, 'url', ?, ?, ?)`,
            [deliverableId, id, (validatedData as unknown as { phase_id?: string }).phase_id || 'deliverable', u034Url, now],
          );
        }
        linkDeliverableToExecution(id, deliverableId);
      } catch (err) {
        console.warn('[tasks PATCH] U034 deliverable_url register skipped:', (err as Error).message);
      }
    }
    // ── STATUS: through the state machine ─────────────────────────────────────
    if (u035StatusTarget !== null) {
      try {
        await transition(id, u035StatusTarget, {
          actor: actingAgentId ?? cfAccessEmail ?? 'operator',
          reason: `[PATCH /api/tasks/{id}] ${existing.status} → ${u035StatusTarget}`,
          expectedFrom: existing.status as LifecycleState,
          ...(u035StatusTarget === 'review' ? {expectedExecutionId:validatedData.execution_id} : {}),
        });
      } catch (err) {
        if (err instanceof TransitionError) {
          if (err.code === 'NOT_FOUND') {
            return NextResponse.json({ error: 'Task not found' }, { status: 404 });
          }
          if (err.code === 'CAS_CONFLICT') {
            return NextResponse.json(
              { error: err.message, code: err.code,
                hint: 'Someone else already moved this task. Reload the card and try again.' },
              { status: 409 },
            );
          }
          if (err.code === 'ILLEGAL_TRANSITION') {
            const legalFrom = LEGAL_TRANSITIONS[existing.status as LifecycleState];
            const legalTargets = legalFrom ? Array.from(legalFrom) : [];
            return NextResponse.json(
              {
                error: err.message,
                code: err.code,
                currentStatus: existing.status,
                legalTargets,
                hint: `From '${existing.status}', legal targets are: ${legalTargets.join(', ') || '(none)'}`,
              },
              { status: 409 },
            );
          } else if (err.code === 'WIP_LIMIT') {
            // MR-12: server-side WIP limit — the target column is full. 429 so
            // the board can surface "column at capacity" distinctly from a
            // validation failure; the UI already refuses this drop client-side.
            return NextResponse.json(
              {
                error: err.message,
                code: err.code,
                hint: 'The target column is at its WIP limit. Move a task out of it first, or retry with an operator override.',
              },
              { status: 429 },
            );
          } else {
            return NextResponse.json({ error: err.message, code: err.code }, { status: 422 });
          }
        } else {
          throw err;
        }
      }
    }

    if (u035StatusTarget === 'review') completeExecution(id, validatedData.execution_id);

    // ── Supplementary UPDATE: fields transition() does not own ────────────────
    if (updates.length > 0 || u035StatusTarget !== null) {
      updates.push('updated_at = ?');
      values.push(now);
      if (validatedData.status !== undefined || validatedData.assigned_agent_id !== undefined) {
        try { updates.push('last_progress_at = ?'); values.push(now); } catch {}
      }
      values.push(id);
      getDb().transaction(() => {
        if (agentCompanyId) {
          assertTaskCompany(getDb(), id, agentCompanyId);
          assertAgentCompany(getDb(), validatedData.assigned_agent_id, agentCompanyId);
          assertAgentCompany(getDb(), validatedData.updated_by_agent_id, agentCompanyId);
        }
        run(`UPDATE tasks SET ${updates.join(', ')} WHERE id = ?`, values);
        if (validatedData.assigned_agent_id && validatedData.assigned_agent_id !== existing.assigned_agent_id) {
          const agent = queryOne<Agent>('SELECT name FROM agents WHERE id = ?', [validatedData.assigned_agent_id]);
          run(`INSERT INTO events (id, type, agent_id, task_id, message, created_at) VALUES (?, ?, ?, ?, ?, ?)`,
            [uuidv4(), 'task_assigned', validatedData.assigned_agent_id, id, `"${existing.title}" assigned to ${agent!.name}`, now]);
        }
      }).immediate();
      // Notify only after assignment and its audit event commit together.
      if (validatedData.assigned_agent_id && validatedData.assigned_agent_id !== existing.assigned_agent_id) {
        // Routing correction learning, only after the UPDATE succeeded: a verified person (not an agent, not the bearer token) moving the task to another department's agent teaches the router.
        noteReassignment(existing, validatedData.assigned_agent_id, !validatedData.updated_by_agent_id && await isHumanSession(request));
        try { notifyOwnerAssigned(id, { department: existing.department }); } catch { /* non-fatal */ }
      }

      // MR-30 — capture a block-history snapshot when the UPDATE just landed a
      // manual block (entering `blocked` with blocked_reason/blocked_on_human/ask).
      // The snapshot preserves WHY the card was blocked so the operator can
      // review the history even after the card leaves the blocked column.
      // Gated on a genuine ENTRY into blocked (existing.status !== 'blocked'):
      // transition() is idempotent for same-state, so a re-sent status=blocked
      // PATCH on an already-blocked card must not write a duplicate (and, when
      // the payload carries no blocked fields, all-NULL) history row. When the
      // payload omits the human-block fields, fall back to the task's existing
      // SYSTEM block metadata (qc-scorer / dispatch / sweep columns) so the
      // snapshot is never emptier than the card it describes.
      if (enteringBlocked && existing.status !== 'blocked') {
        const existingTask = existing as Task & {
          block_reason?: string | null;
          block_needs?: string | null;
          block_audience?: 'OWNER' | 'SYSTEM' | null;
          blocked_on_human?: string | null;
          ask?: string | null;
        };
        const onHuman = blockedPayload.blocked_on_human ?? existingTask.blocked_on_human ?? null;
        const askVal = blockedPayload.ask ?? existingTask.ask ?? null;
        recordBlockEvent({
          taskId: id,
          blockReason: blockedPayload.blocked_reason ?? existingTask.block_reason ?? null,
          blockedOnHuman: onHuman,
          ask: askVal,
          blockNeeds: askVal ?? existingTask.block_needs ?? null,
          blockAudience:
            onHuman === 'owner' ? 'OWNER' :
            onHuman === 'operator' ? 'SYSTEM' :
            existingTask.block_audience ?? null,
          actor: actingAgentId ?? 'operator',
        });
      }
    }
    // ── U034 deliverable_url register MOVED ABOVE the status-transition block (v6.0.97 CI repair):
    // the producer protocol PATCHes {status:'review', deliverable_url} in ONE request; the
    // FIX 25 review-evidence gate inside transition() requires the registered deliverable
    // to EXIST by the time the review move is checked, so the row must be materialized
    // first. The old after-transition position made every single-request producer PATCH
    // 422 (PRECONDITION_EVIDENCE) with the row written afterwards into a 422'd request —
    // u034-four-fields.test.ts caught this ordering defect.

    // U034: `qc_scores` — persist the SCALARS. task_qc_results has no column for
    // the per-gate array (schema.ts:596-607), and the array already rides in the
    // producer's own `note` (cc_board.py:591-596). Do NOT add a column here — a
    // migration is out of scope for this unit.
    if (u034Qc && typeof u034Qc.min_average === 'number') {
      try {
        run(
          `INSERT INTO task_qc_results
             (id, task_id, workspace_id, department_slug, score, passed, scoring_path, attempt, scored_at)
           VALUES (?, ?, ?, ?, ?, ?, 'producer-reported', 1, ?)`,
          [
            uuidv4(), id,
            (existing as Task).workspace_id ?? null,
            (existing as Task).department ?? null,
            u034Qc.min_average as number,
            u034Qc.overall_pass === true ? 1 : 0,
            now,
          ],
        );
      } catch (err) {
        console.warn('[tasks PATCH] U034 qc_scores persist skipped:', (err as Error).message);
      }
    }

    // A41 — the ONE shared projection (src/lib/board/task-row-projection.ts),
    // not a second smaller SELECT. This site previously assembled its own join
    // list (no model_registry at all, so its payload had NO model_label /
    // model_provider / provider_truth), which meant the live-update surface
    // and the refresh surface disagreed about the same task the moment a PATCH
    // fanned out. broadcast() now also re-projects at the choke point, but
    // fetching the shared shape here keeps the payload it hands over complete.
    const task = loadTaskRow(id);

    // Broadcast task update via SSE
    if (task) {
      broadcast({
        type: 'task_updated',
        payload: task,
      });
    }

    // ── Persona completion feedback loop (PRD 1.4) ─────────────────────────
    // When a task transitions to `done` via human approval (PATCH status=done),
    // fire record-completion so persona_performance accumulates outcome data.
    // Skip when persona_id is null (unassigned tasks) — per PRD spec.
    // The QC auto-approve path is handled inside runQCOnReview (qc-scorer.ts).
    const transitionedToDone =
      validatedData.status === 'done' && existing.status !== 'done';
    if (transitionedToDone && task?.persona_id) {
      // PRD 2.9(f): when task.department is null, resolve the workspace slug
      // from the DB rather than falling back to workspace_id raw (which is a
      // UUID for UI-created workspaces). department_id must always be a
      // canonical slug, never a UUID, so persona_selection_log keys are stable.
      const taskDept = (task as Task & { department?: string | null }).department ?? null;
      let deptSlug: string | null = taskDept;
      if (!deptSlug && task.workspace_id) {
        try {
          const ws = queryOne<{ slug: string }>(
            'SELECT slug FROM workspaces WHERE id = ?',
            [task.workspace_id],
          );
          deptSlug = ws?.slug ?? task.workspace_id;
        } catch {
          deptSlug = task.workspace_id;
        }
      }
      // Apply canonical normalization so the slug is always in the ZHC set.
      if (deptSlug) deptSlug = canonicalDeptSlug(deptSlug) || deptSlug;
      // Pass task title + description as --task-output so the Python
      // record_completion() function can write the persona_performance row.
      // D7: credit EVERY blended persona (voice + topic + any subtask-decomposition
      // personas), not just the primary voice mirror — see recordPersonaCompletions.
      const taskOutput = [task.title, task.description].filter(Boolean).join(' — ');
      recordPersonaCompletions(id, task.persona_id, deptSlug, taskOutput);
    }

    // ── QC-Agent auto-scorer ────────────────────────────────────────────────
    // When a task transitions INTO `review`, fire the QC auto-scorer (fire and
    // forget — never blocks the HTTP response). The scorer:
    //   1. Fetches the task's assigned SOP + success_criteria.
    //   2. Uses the configured LLM (OPENAI/GOOGLE key) or a heuristic fallback.
    //   3. Score ≥8.5 → moves task to `done` + writes task_completed event.
    //      Score <8.5 → returns to `backlog` (re-enters intake/auto-route) +
    //      appends gap notes. (QC-01: the scorer writes `backlog`, not
    //      `in_progress` — a failed task re-routes through intake, it does not
    //      resume the old dispatch.)
    //   4. Always writes a `qc_review` event for the audit trail.
    //
    // Disable with DISABLE_QC_AUTO_SCORER=1 (env).
    const transitionedToReview =
      validatedData.status === 'review' && existing.status !== 'review';
    if (transitionedToReview) {
      // Fire-and-forget: don't await — QC runs asynchronously after response.
      runQCOnReview(id).catch((err) => {
        console.error('[tasks PATCH] QC auto-scorer fire-and-forget error:', err);
      });
    }

    // Trigger auto-dispatch if needed
    if (shouldDispatch) {
      // Call dispatch endpoint asynchronously (don't wait for response)
      const missionControlUrl = getMissionControlUrl();
      fetch(`${missionControlUrl}/api/tasks/${id}/dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' }
      }).catch(err => {
        console.error('Auto-dispatch failed:', err);
      });
    }

    return NextResponse.json(task);
  } catch (error) {
    if (error instanceof TaskAgentAccessError) return NextResponse.json({ error: error.message }, { status: error.status });
    console.error('Failed to update task:', error);
    return NextResponse.json({ error: 'Failed to update task' }, { status: 500 });
  }
}

// DELETE /api/tasks/[id] - Delete a task
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const { id } = await params;
    const existing = queryOne<Task>('SELECT * FROM tasks WHERE id = ?', [id]);

    if (!existing) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }

    if (existing.source === AD_TO_TEXT_BOARD_SOURCE) {
      return NextResponse.json({ error: 'Open Ad to Text System to manage this campaign.' }, { status: 409 });
    }

    // B8 / AUD-46 — a hard DELETE is REFUSED unless a soft-archive preceded it.
    //
    // Everything below this line is IRREVERSIBLE: the task row and its cascaded
    // children (history, deliverables, QC results, events) are destroyed with no
    // tombstone. `archived_at` already exists (migration 058) and the board already
    // hides archived cards — a soft-archive is ALREADY the lossless way to take a
    // card off the board, there was just nothing forcing its use. This forces it,
    // and fails CLOSED. Archive first via POST /api/tasks/<id>/archive, then delete.
    try {
      assertArchivedBeforeHardDelete(getDb(), 'tasks', id);
    } catch (err) {
      if (err instanceof HardDeleteWithoutArchiveError) {
        return NextResponse.json(hardDeleteRefusedResponseBody(err), { status: 409 });
      }
      throw err;
    }

    // Delete or nullify related records first (foreign key constraints).
    //
    // Tables with `ON DELETE CASCADE` (task_history, planning_questions,
    // planning_specs, task_activities, task_deliverables, task_events,
    // task_qc_results) and `ON DELETE SET NULL` (execution_queue) are handled
    // automatically by SQLite. The rows below are the ones whose FK to tasks(id)
    // carries NO action clause — with `PRAGMA foreign_keys=ON` those references
    // HARD-BLOCK the task delete, which is why DELETE returned a generic 500
    // once a task had any persona-selection / persona-performance history (every
    // task acquires those the moment the persona backfill sweep runs).
    // MR-05: soft-delete session rows referencing the deleted task so the
    // completion webhook's task_id-based attribution still degrades cleanly
    // (it will detect the stale task_id and fall back to the agent scan).
    run("UPDATE openclaw_sessions SET status = 'deleted', deleted_at = datetime('now') WHERE task_id = ?", [id]);
    run('DELETE FROM events WHERE task_id = ?', [id]);
    // Conversations reference tasks - nullify (task_id is nullable there).
    run('UPDATE conversations SET task_id = NULL WHERE task_id = ?', [id]);
    // persona_selection_log / persona_performance carry a plain (no-action) FK
    // and a NOT NULL task_id, so they cannot be nullified — delete the
    // task-scoped analytics rows. Guarded: older DBs may predate these tables.
    try {
      run('DELETE FROM persona_selection_log WHERE task_id = ?', [id]);
    } catch (err) {
      console.warn('[tasks DELETE] persona_selection_log cleanup skipped:', (err as Error).message);
    }
    try {
      run('DELETE FROM persona_performance WHERE task_id = ?', [id]);
    } catch (err) {
      console.warn('[tasks DELETE] persona_performance cleanup skipped:', (err as Error).message);
    }

    // Now delete the task (cascades to the ON DELETE CASCADE children above).
    run('DELETE FROM tasks WHERE id = ?', [id]);

    // Broadcast deletion via SSE
    broadcast({
      type: 'task_deleted',
      payload: { id },
    });

    return NextResponse.json({ success: true });
  } catch (error) {
    console.error('Failed to delete task:', error);
    return NextResponse.json({ error: 'Failed to delete task' }, { status: 500 });
  }
}
