/**
 * ad-campaigns.ts — Skill 48 (facebook-ad-generator) → Command Center board.
 *
 * An external producer (the OpenClaw Skill 48 assembly line) drives a 10-stage
 * Facebook/Instagram ad run with two human pause points. This module lands that
 * run on the existing Kanban board as a campaign + one card per stage, and moves
 * those cards through the lifecycle as the run progresses.
 *
 * DESIGN CONSTRAINTS (why this looks the way it does):
 *   - CREATE uses a DIRECT INSERT (mirrors POST /api/campaigns), NOT
 *     createTaskCore(): createTaskCore() auto-routes and fires autoDispatchTask()
 *     — a real OpenClaw invocation per card. For an externally-driven assembly
 *     line that would fire ~8 redundant agent runs and is wrong here.
 *   - MOVES go through the canonical `transition()` engine (legal-map enforced,
 *     task_events + SSE written), NOT through PATCH /api/tasks/[id]: that route
 *     adds a Triad gate, a QC auto-scorer on →review (which would auto-advance
 *     review→done and skip the human pause), and a blocked-authority gate. None
 *     of those apply to this pipeline.
 *   - `operatorOverride: true` is required on every move because ad cards have
 *     assigned_agent_id = NULL; the in_progress precondition would otherwise fail.
 *   - The OpenClaw `agent_id` is provenance ONLY. It is NEVER written to
 *     tasks.assigned_agent_id (an FK into the CC `agents` table — an external id
 *     would break the constraint). It lives in the card description.
 *
 * Idempotency: keyed on `job_id` (the Skill 48 receipt id == ledger run_id),
 * which becomes campaigns.id AND every tasks.campaign_id. Re-creating returns the
 * existing campaign + cards without writing or duplicating.
 *
 * D14 (Skill 75 typed completion contract): a campaign carries a typed
 * contract/version (explicit `contract` at create, or the canonical 12-stage
 * inference — see resolveCampaignContract). For `skill75` campaigns the server
 * boundary REFUSES the campaign completion claim (epic → done flipping the
 * campaign row) unless required stages are complete, revision-bound approvals
 * cover the current artifact revisions, independent reviewer evidence exists
 * (self-approval rejected), final delivery evidence is registered AND
 * reachable, and the board's self-reported rows reconcile to the native
 * workflow census. The epic card's own lifecycle (legal map, FIX 25 evidence
 * gate) is unchanged — "an epic marked done can never complete the campaign"
 * is enforced on the completion claim. `legacy` campaigns — every supported
 * non-Skill-75 producer — keep their exact previous behavior. The named
 * consumer contract lives in work/S75-W08-U2/CONTRACT.md.
 */

import { v4 as uuidv4 } from 'uuid';
import { queryOne, queryAll, run, transaction } from '@/lib/db';
import { broadcast } from '@/lib/events';
import { recordStatusEvent, transition, TransitionError } from '@/lib/task-lifecycle';
import { recordBlockEvent } from '@/lib/block-events';
import { stopCardPermanently } from '@/lib/stop-card';
import { openOwnerQuestion, buildOwnerBlockRecommendation, claimPush } from '@/lib/owner-questions';
import { isBlankAsk } from '@/lib/blocked-ask';
import { collectCompletionEvidence } from '@/lib/completion-evidence';
import { normalizeRequesterSessionKey } from '@/lib/requester-session';
import { canonicalDeptSlug } from '@/lib/routing/canonical-slug';
import { installedCompanyIdentity, isPlaceholderCompany, isSentinelCompanyId } from '@/lib/db/branding-seed';
import { ensureCampaignCompanyColumn } from '@/lib/campaigns';
import { personaCompanyContext } from '@/lib/persona-company';
import * as fs from 'fs';
import { z } from 'zod';
import { RUN_COLUMNS, runColumnIndex } from '@/components/kanban/run-columns';
import { DEFAULT_PERSONA_FALLBACK } from '@/lib/persona-selector';
import { SENTINEL_IDS } from '@/lib/tasks';
import {
  SKILL75_TYPED_CONTRACT,
  LEGACY_CONTRACT,
  SKILL75_REQUIRED_APPROVAL_KINDS,
  formatContractMarker,
  parseContractMarker,
  isCanonicalSkill75StageSet,
  parseSkill75Envelope,
  type CampaignContract,
  type Skill75ApprovalEnvelope,
  type Skill75ReviewEnvelope,
  type Skill75NativeCensusEnvelope,
  type Skill75Envelope,
} from '@/lib/validation';
import type { Task, TaskDeliverable } from '@/lib/types';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type AdCardStatus = 'backlog' | 'in_progress' | 'review' | 'blocked' | 'done';

/**
 * F9 (report 2.4 G) — EVERY card this producer creates carries its own
 * `tasks.source`. Ad cards are inserted straight into Backlog, unassigned, and
 * used to carry no source at all, so every board advancer selected them like
 * ordinary queued work: the intake sweep routed each stage card and dispatched
 * it as a SECOND executor beside the live Skill 75/48 run, with its own
 * audience-confirm hold, review-evidence gate and owner-question reminders.
 * The value joins ENGINE_OWNED_SOURCES below, so the sweeps exclude these cards
 * in their SELECTs and the dispatcher's GUARD 4d refuses them on a direct call.
 */
export const AD_CAMPAIGN_SOURCE = 'ad-campaign';

/**
 * DEC8 order D7 (row 35) — every non-mechanical card carries a persona.
 * These cards are created by a DIRECT INSERT below (never createTaskCore) and
 * are engine-owned (never board-dispatched), so neither the create-time
 * selection nor the dispatch-time heal gate ever runs on them. On the operator
 * Mac that left 25 of the last 50 finished cards persona-less. The pin mirrors
 * deriveDepartmentDefaultPersona's db tiers (department sticky lead, junk
 * sentinel ids rejected, → pinned house-voice constant), flagged
 * persona_fallback=1 for audit. The company-config tier needs a task-row
 * company context this direct-insert path has no row for yet, so it is
 * skipped here; migration 190 backfills on the same tiers.
 *
 * Z17 (B4) — the pin now also STATES ITSELF on the card as a provenance line:
 * `state=fallback` (or `state=approved` when the run carried a producer
 * decision), with the source, executor and digest. `persona_id` alone reads
 * like a chosen voice; the owner could not tell a sticky department default
 * from an approved one. The line is additive — the persona columns and every
 * existing reader are unchanged.
 */
/**
 * Z08 D6 — more than one real company on this box. An empty persona catalog is
 * only harmless with exactly one real company; with several, an unprovable
 * sticky row must not answer.
 */
function multiCompanyBox(): boolean {
  try {
    const rows = queryAll<{ id: string; name: string | null; slug: string | null }>(
      'SELECT id, name, slug FROM companies',
    ).filter((c) => !isPlaceholderCompany(c));
    return rows.length > 1;
  } catch {
    return false;
  }
}

/**
 * Z08 (B2) — the persona ids THIS company's own catalog/config names.
 *
 * Returns [] when no company-scoped catalog is configured for the box: on a
 * single-company install every sticky row is that company's anyway, so an empty
 * list must not reject a legitimate persona. When a catalog IS configured, only
 * an id it names may answer — that is what stops a same-named department in
 * another company from lending its persona to this company's card. Never
 * throws: an unreadable catalog degrades to the empty list.
 */
function companyPersonaIds(companyId: string): string[] {
  const ids: string[] = [];
  try {
    const context = personaCompanyContext(companyId);
    const catalog = JSON.parse(fs.readFileSync(context.personaCatalog, 'utf8')) as {
      personas?: Record<string, unknown>;
    };
    if (catalog?.personas && typeof catalog.personas === 'object') ids.push(...Object.keys(catalog.personas));
    const config = JSON.parse(fs.readFileSync(context.companyConfig, 'utf8')) as {
      default_persona_id?: unknown;
      governance_persona_id?: unknown;
    };
    for (const v of [config.default_persona_id, config.governance_persona_id]) {
      if (typeof v === 'string' && v.trim()) ids.push(v.trim());
    }
  } catch {
    /* no company-scoped catalog on this box — every id is this company's */
  }
  return ids;
}

function pinAdCardPersona(
  taskId: string,
  department: string,
  companyId: string,
  decision?: { decision_id?: string; source?: string; executor?: string; digest?: string; voice?: string } | null,
): void {
  try {
    const dept = canonicalDeptSlug(department || '') || 'general-task';
    // Z08 (B2) — `persona_assignment` has no company column, so the persona of
    // a same-named department in ANOTHER company must not answer. The sticky
    // read is now constrained to a persona the scoped company's own persona
    // catalog/config names; nothing provable leaves the house-voice constant,
    // which is company-neutral by construction.
    const companyPersonas = new Set(companyPersonaIds(companyId));
    const sticky = queryOne<{ persona_id: string; persona_name: string | null; persona_mode: string | null }>(
      `SELECT persona_id, persona_name, persona_mode
         FROM persona_assignment
        WHERE department_id = ? AND persona_id IS NOT NULL AND persona_id != ''
        ORDER BY last_assigned_at DESC, switch_count DESC, persona_id ASC
        LIMIT 1`,
      [dept],
    );
    // Z08 D6 — an EMPTY catalog is unprovable on a multi-company box (the
    // default state: no MC_PERSONA_COMPANY_CONTEXTS_JSON), so it must not let
    // another company's sticky row answer. Single-company boxes keep it.
    const stickyId =
      sticky?.persona_id && !SENTINEL_IDS.has(sticky.persona_id) &&
      (companyPersonas.has(sticky.persona_id) ||
        (companyPersonas.size === 0 && !multiCompanyBox()))
        ? sticky.persona_id
        : null;
    const personaId = stickyId ?? DEFAULT_PERSONA_FALLBACK;
    const personaName = (stickyId ? sticky?.persona_name : null) || 'Blackceo House Voice';
    const personaMode = (stickyId ? sticky?.persona_mode : null) || 'leadership';
    const now = new Date().toISOString();
    run(
      `UPDATE tasks
          SET persona_id = ?, persona_name = ?, persona_mode = ?,
              persona_score = NULL, persona_version = 1,
              persona_selected_at = ?, persona_fallback = 1,
              persona_reason = ?
        WHERE id = ? AND (persona_id IS NULL OR persona_id = '')`,
      [
        personaId,
        personaName,
        personaMode,
        now,
        'Ad-run stage card (engine-owned; never board-dispatched) has no selector turn, so it carries the department default persona.',
        taskId,
      ],
    );
    // Z17 (B4) — state the decision ON the card. A producer decision that
    // reached this run is named (approved/degraded per the bundle); with none,
    // the card says so explicitly instead of letting the persona columns imply
    // an approved voice.
    const state = decision?.voice && decision?.digest ? 'approved' : 'degraded';
    const line =
      `Persona decision: ${decision?.decision_id || 'unrecorded'} state=${state} ` +
      `source=${decision?.source || 'fallback'} voice=${decision?.voice || personaId} ` +
      `executor=${decision?.executor || 'unrecorded'} digest=${(decision?.digest || 'none').slice(0, 16)}`;
    run(
      `UPDATE tasks SET description = COALESCE(description, '') || ? WHERE id = ?`,
      [`\n\n${line}`, taskId],
    );
  } catch (err) {
    // Never fail card creation on the persona pin: the card is the work.
    console.warn('[ad-campaigns] persona pin skipped for card', taskId, (err as Error).message);
  }
}

export interface AdStageInput {
  slug: string;
  title?: string;
}

export interface CreateAdCampaignInput {
  job_id: string;
  show_name: string;
  owner?: string;
  department?: string;
  workspace?: string;
  agent_id?: string;
  /** Optional epic title prefix; default 'FB Ad Run' when absent. */
  title_prefix?: string;
  money_ceiling_usd?: number;
  estimated_cost_usd?: number;
  show_date?: string;
  stages?: AdStageInput[];
  /**
   * D14 — typed completion contract/version. Absent = resolved by the
   * canonical-stage inference (see resolveCampaignContract); `legacy` keeps the
   * exact pre-D14 behavior for every non-Skill-75 producer.
   */
  contract?: CampaignContract | null;
  /**
   * D14 — the run's canonical origin record (spec 5.4), stamped onto every
   * campaign card so report-back returns to the recorded requester
   * conversation instead of a global owner Telegram destination.
   */
  requester_channel?: string | null;
  requester_chat_id?: string | null;
  requester_session_key?: string | null;
  /**
   * Z08 (B1) — the company the producer claims. Checked against this service
   * call's authenticated tenant context at the boundary; a claim that disagrees
   * is refused, never silently overridden.
   */
  company_id?: string | null;
  /**
   * Z17 — the run's persona DECISION (decision id, source, executor, voice,
   * digest) when the producer resolved one. Additive/optional: absent keeps
   * the exact pre-Z17 card text apart from the explicit `state=fallback` line
   * that now states the department-default pin.
   */
  persona_decision?: {
    decision_id?: string;
    source?: string;
    executor?: string;
    voice?: string;
    digest?: string;
  } | null;
}

export interface MoveAdStageInput {
  stage_slug: string;
  status: AdCardStatus;
  reason?: string | null;
  actor?: string | null;
  blocked_reason?: 'decision' | 'approval' | 'credential' | 'payment' | null;
  blocked_on_human?: 'owner' | 'operator' | null;
  ask?: string | null;
  /**
   * F10 (a) — the producer ALREADY asked this question in the client's chat.
   * The Command Center still opens the owner question on the card (one shared
   * record, so an answer on either side lands somewhere real) but sends NO
   * second message: the client has been asked once, in the chat where the work
   * lives. Without this, every Skill 75 approval stop asked twice.
   */
  asked_in_chat?: boolean;
  /** D14 — what proves this move's work landed (required on Skill 75 review/done). */
  evidence?: string | null;
  /** D14 — the INDEPENDENT reviewer for a done move (never the actor). */
  reviewer?: string | null;
  /** D14 — a revision-bound approval decision, persisted as a durable record. */
  approval?: Skill75ApprovalEnvelope | null;
  /** D14 — an explicit independent-review record, persisted as a durable record. */
  review?: Skill75ReviewEnvelope | null;
}

export interface StageRef {
  slug: string;
  id: string;
  status: string;
}

export interface CreateAdCampaignResult {
  ok: true;
  created: boolean;
  campaign_id: string;
  parent_id: string | null;
  stages: StageRef[];
  title_prefix?: string;
}

/**
 * Domain error with an HTTP status hint, so the thin route layer can map cleanly
 * (validation / blocked-gate failures → 400, missing card → 404).
 */
export class AdCampaignError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'AdCampaignError';
  }
}

// Default stage list when the producer does not pass `stages`. The producer
// SHOULD pass its own to stay authoritative; this keeps CC decoupled from
// Skill 48 internals while still giving stable slugs. (`epic` is the parent.)
export const DEFAULT_AD_STAGES: AdStageInput[] = [
  { slug: 's1-overlays', title: 'Stage 1 — Overlays' },
  { slug: 's2-bodies', title: 'Stage 2 — Bodies' },
  { slug: 's3-headlines', title: 'Stage 3 — Headlines' },
  { slug: 's4-prompts', title: 'Stage 4 — Prompts' },
  { slug: 's5-images', title: 'Stage 5 — Images' },
  { slug: 's6-adtext', title: 'Stage 6 — Ad text' },
  { slug: 's7-deliver', title: 'Stage 7 — Deliver' },
];

// ---------------------------------------------------------------------------
// One card per Drama Studio run (U23)
// ---------------------------------------------------------------------------
//
// The engine uses the two doors every ad run uses, with one card instead of thirteen:
//
//   POST  /api/ad-campaigns         stages = the seven RUN_COLUMNS. Makes the one card. Sent again,
//                                   it gives the same card back.
//   PATCH /api/ad-campaigns/<run>   stage_slug = the furthest column that has started, status, and
//                                   evidence = the run's summary as JSON (RunSummarySchema):
//                                   the block of engine/progress.py read(), STATE.json's
//                                   `decisions`, and the money spent and the limit.
//   POST  /api/tasks/<card>/deliverables   each picture and clip as it lands, and the final links.
//   GET   /api/ad-campaigns/<run>   card_questions: an answer pressed on the board, by decision_id.
//
// A run that sends its own twelve stages, or a picture ad, keeps its cards exactly as before.

type RunTask = Task & { stage_slug: string };

const text = z.string().catch('');
const money = z.number().nonnegative().nullable().catch(null);

/** One question, in the words of engine/decisions.py (FIELDS). */
const RunDecisionSchema = z.object({
  id: z.string().min(1).max(80),
  kind: text,
  ask: z.string().min(1),
  options: z.array(z.object({ label: z.string().min(1), note: z.string().nullable().catch(null) })).min(1),
  recommended: z.string().nullable().catch(null),
  parts: z.array(z.string()).length(3).nullable().catch(null),
  status: z.string(),
  answer: z.string().nullable().catch(null),
});

/**
 * Every field has a fallback and unknown fields are dropped: whatever a newer engine sends, the
 * card still draws. A question that cannot be read is left off; the other places still show it.
 */
const RunSummarySchema = z.object({
  done: z.number().int().nonnegative().catch(0),
  total: z.number().int().nonnegative().catch(0),
  steps: z.array(z.object({ name: text, says: text })).catch([]),
  next: text,
  why: z.object({ what_went_wrong: text, what_to_do: text, back_on_track: text }).nullable().catch(null),
  decisions: z.array(RunDecisionSchema.nullable().catch(null)).catch([])
    .transform((all) => all.filter((d) => d !== null)),
  spent_usd: money,
  spend_limit_usd: money,
});
type RunSummary = z.infer<typeof RunSummarySchema>;
type RunDecision = z.infer<typeof RunDecisionSchema>;

export interface RunCardDecision extends Pick<RunDecision, 'id' | 'kind' | 'ask' | 'options' | 'recommended' | 'parts'> {
  /** What the card says once nothing is asked any more; null while the buttons are live. */
  closing: string | null;
}

/** What the one card shows (GET /api/ad-campaigns/<run>, campaign.run_card). */
export interface RunCard extends Omit<RunSummary, 'decisions'> {
  column: string;
  decisions: RunCardDecision[];
  files: Array<Pick<TaskDeliverable, 'title' | 'deliverable_type' | 'path' | 'mime_type'>>;
}

const isRunColumnList = (stages: AdStageInput[] | undefined): boolean =>
  stages?.length === RUN_COLUMNS.length && RUN_COLUMNS.every((c) => stages.some((s) => s.slug === c.slug));

/** The run's one card, or null when the campaign has a card per stage. */
const asRunCard = (cards: Task[]): RunTask | null =>
  cards.length === 1 && runColumnIndex((cards[0] as RunTask).stage_slug) >= 0 ? (cards[0] as RunTask) : null;

/** The summary is one activity row per card, written over by the next post. */
const summaryRowId = (cardId: string): string => `run-card:${cardId}`;

/** null when the text is not a summary (a plain sentence, half a file). */
function parseRunSummary(raw: string | null | undefined): RunSummary | null {
  try {
    const parsed = RunSummarySchema.safeParse(JSON.parse(raw ?? ''));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

// The words engine/decisions.py uses, so every place says the same.
const NOTHING_NEEDED = 'This is taken care of. Nothing is needed from you.';
const SAY_WHAT = 'What should we change? Tell us in your own words.';

const answeredWith = (answer: string): string => `Answered: ${answer}.`;

/** The engine knows best; a press on the board counts until the engine has looked. */
function closingWords(d: RunDecision, pressed: string | undefined, ended: boolean): string | null {
  if (d.status !== 'open') return d.status === 'answered' && d.answer ? answeredWith(d.answer) : NOTHING_NEEDED;
  if (pressed) return answeredWith(d.options.find((o) => pressed.startsWith(`${o.label}: `))?.label ?? pressed); // without the change words
  return ended ? NOTHING_NEEDED : null;
}

function readRunCard(card: RunTask): RunCard {
  const kept = queryOne<{ metadata: string }>('SELECT metadata FROM task_activities WHERE id = ?', [summaryRowId(card.id)]);
  const summary = parseRunSummary(kept?.metadata) ?? RunSummarySchema.parse({});
  const pressed = new Map(
    queryAll<{ target_ref: string; answer: string }>(
      `SELECT target_ref, answer FROM owner_questions WHERE task_id = ? AND target_ref IS NOT NULL AND answered_at IS NOT NULL`,
      [card.id],
    ).map((row) => [row.target_ref, row.answer]),
  );
  return {
    ...summary,
    column: card.stage_slug,
    decisions: summary.decisions.map((d) => ({
      id: d.id,
      kind: d.kind,
      ask: d.ask,
      options: d.options,
      recommended: d.kind === 'money' ? null : d.recommended, // money never has a preset answer
      parts: d.parts,
      closing: closingWords(d, pressed.get(d.id), card.status === 'done'),
    })),
    files: queryAll(
      `SELECT title, deliverable_type, path, mime_type FROM task_deliverables
        WHERE task_id = ? AND path IS NOT NULL ORDER BY created_at, rowid`,
      [card.id],
    ),
  };
}

/** Say that the card changed, so every open board draws it again. */
function announceRunCard(cardId: string, now: string): Task {
  run('UPDATE tasks SET updated_at = ? WHERE id = ?', [now, cardId]);
  const card = queryOne<Task>('SELECT * FROM tasks WHERE id = ?', [cardId])!;
  broadcast({ type: 'task_updated', payload: card });
  return card;
}

/** One post of the engine: the card's column, its status and what it says. Never a second card. */
async function moveRunCard(jobId: string, card: RunTask, input: MoveAdStageInput, actor: string, now: string): Promise<Task> {
  if (input.status === 'blocked') {
    throw new AdCampaignError(400, 'RUN_CARD_NOT_PARKED', "a run's one card is never parked: send the open question in evidence.decisions");
  }
  const last = RUN_COLUMNS[RUN_COLUMNS.length - 1].slug;
  if (input.status === 'done' && input.stage_slug !== last) {
    throw new AdCampaignError(400, 'RUN_NOT_DELIVERED', `a run is done in the ${last} column only`);
  }
  // The engine sends the furthest column, so a post from further back is an old one that comes in late.
  if (runColumnIndex(input.stage_slug) < runColumnIndex(card.stage_slug)) return card;
  const move = { actor, reason: input.reason ?? undefined, operatorOverride: true };
  if (card.status === 'done' && input.status !== 'done') { // the client asked for a change after all
    await transition(card.id, 'backlog', move); // the only way out of done
    run('UPDATE campaigns SET status = ?, updated_at = ? WHERE id = ?', ['active', now, jobId]);
  }
  await transition(card.id, input.status, move);
  run('UPDATE tasks SET stage_slug = ?, last_progress_at = ? WHERE id = ?', [input.stage_slug, now, card.id]);
  if (input.stage_slug !== card.stage_slug) {
    recordStatusEvent(card.id, input.status, input.status, { actor, reason: `${card.stage_slug} to ${input.stage_slug}` });
  }
  const summary = parseRunSummary(input.evidence);
  if (summary) {
    run(
      `INSERT INTO task_activities (id, task_id, agent_id, activity_type, message, metadata, created_at)
       VALUES (?, ?, NULL, 'comment', ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET message = excluded.message, metadata = excluded.metadata, created_at = excluded.created_at`,
      [summaryRowId(card.id), card.id, `Your video: ${summary.done} of ${summary.total} parts done`, JSON.stringify(summary), now],
    );
  }
  persistMoveEnvelopes(card.id, summary ? { ...input, evidence: null } : input, actor);
  if (input.status === 'done') {
    run('UPDATE campaigns SET status = ?, updated_at = ? WHERE id = ?', ['complete', now, jobId]);
  }
  return announceRunCard(card.id, now);
}

export interface RunAnswerInput {
  decision_id: string;
  /** The words on the button that was pressed. */
  answer: string;
  /** What to change, in the client's own words; needed when the button says "Change ...". */
  change_words?: string | null;
}

export interface RunAnswerResult {
  status: 200 | 400 | 404 | 409;
  saved: boolean;
  say: string;
  run_card: RunCard | null;
}

/**
 * A press on the board. The first answer is kept and the engine picks it up from card_questions and
 * hands it to the one door every place uses (engine/decisions.py answer()), so an answer that came
 * in somewhere else first still wins there, and the engine's next post says so on this card.
 */
export function answerRunDecision(jobId: string, input: RunAnswerInput): RunAnswerResult {
  const { campaign, cards } = getAdCampaign(jobId); // the same company gate as every read
  const card = campaign ? asRunCard(cards) : null;
  const reply = (status: RunAnswerResult['status'], say: string): RunAnswerResult => ({
    status, saved: status === 200, say, run_card: card && readRunCard(card),
  });
  const decision = card && readRunCard(card).decisions.find((d) => d.id === input.decision_id);
  if (!card || !decision) return reply(404, 'Nothing is waiting for an answer there.');
  if (decision.closing) {
    return reply(409, decision.closing === NOTHING_NEEDED ? NOTHING_NEEDED : `This was already answered. ${decision.closing}`);
  }

  const option = decision.options.find((o) => o.label === input.answer);
  if (!option) return reply(400, 'I did not catch that. Tap one of the answers on the card.');
  let answer = option.label;
  if (/\bchange\b/i.test(option.label)) {
    const words = (input.change_words ?? '').trim();
    if (!words) return reply(400, SAY_WHAT);
    answer = `${option.label}: ${words}`;
  }

  // Asked and answered in one row, so nothing is sent or reminded. There is no `await` between the
  // look above and here, so no other press can get in between.
  const id = uuidv4();
  const now = new Date().toISOString();
  run(
    `INSERT INTO owner_questions (id, task_id, kind, target_ref, short_code, question, recommendation, recommended_value,
                                  asked_at, pushed_at, push_delivery, answered_at, answer, answer_source)
     VALUES (?, ?, 'owner_block', ?, ?, ?, ?, ?, ?, ?, 'asked_in_chat', ?, ?, 'board')`,
    [id, card.id, decision.id, id, decision.ask, decision.recommended ?? 'Only you can say yes or no.', decision.recommended,
      now, now, now, answer],
  );
  announceRunCard(card.id, now);
  return reply(200, `Thank you. ${answeredWith(option.label)}`);
}

const EPIC_SLUG = 'epic';
const VALID_BLOCKED_REASONS = new Set(['decision', 'approval', 'credential', 'payment']);

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Resolve a workspace slug/id/name → one LIVE workspace row, or null.
 *
 * Z08 (B1/B2) — the lookup used to be company-blind with `LIMIT 1`, so a slug
 * that exists in two companies (two `video` teams, or an archived one and a
 * live one) could bind the campaign to the other company's workspace. Now:
 *   - archived rows are excluded (an archived Video record is never the target);
 *   - when `companyId` is given, only that company's rows are considered;
 *   - two live rows are AMBIGUOUS → null, never a first-row pick.
 * The row carries its `company_id`, which is what the caller derives the
 * campaign's company FROM — the named workspace is this door's authenticated
 * scope, so it can never be attributed to a company it does not belong to.
 */
function resolveWorkspaceRow(workspace: string | undefined): { id: string; company_id: string | null } | null {
  if (!workspace) return null;
  const w = workspace.toLowerCase();
  const rows = queryAll<{ id: string; company_id: string | null }>(
    `SELECT id, company_id FROM workspaces
      WHERE archived_at IS NULL
        AND (lower(slug) = ? OR lower(id) = ? OR lower(name) = ?)
      ORDER BY id LIMIT 2`,
    [w, w, w],
  );
  return rows.length === 1 ? rows[0] : null;
}

/**
 * Z08 (B1/D4) — the company this create is authenticated as, or null (hold).
 *
 * The ad-campaigns door is a service door: the producer holds the bearer token
 * and names the workspace the run files into. That named workspace IS the
 * authenticated context, so the company is derived from IT — the row's own
 * `company_id`. A producer claim (`input.company_id`) must agree with it, and
 * a claim that names no real company is refused rather than stored.
 *
 * When no workspace is named, only a PROVABLE company answers, in order: the
 * installed identity (`MC_COMPANY_ID`), then the sole real company owning live
 * workspaces. The positional seeder (`resolveActiveCompanyId`) is deliberately
 * NOT consulted here: with no identity it returns the rowid-first real company,
 * so on a two-company box an identity-less create would stamp the wrong team.
 */
function campaignCompany(
  input: CreateAdCampaignInput,
  workspaceRow: { id: string; company_id: string | null } | null,
): string | null {
  const claimed = (input.company_id ?? '').trim() || null;
  if (claimed) {
    if (!queryOne<{ id: string }>('SELECT id FROM companies WHERE id = ?', [claimed])) return null;
    // The workspace's own company is authoritative when one was named.
    if (workspaceRow?.company_id && workspaceRow.company_id !== claimed) return null;
    return claimed;
  }
  if (workspaceRow?.company_id) return workspaceRow.company_id;
  const identity = installedCompanyIdentity();
  if (identity) return identity;
  return soleLiveCompany();
}

/**
 * Z08 D7 — the caller's provable company for a READ, or null when the caller
 * cannot prove one. Same derivation as the create door minus the claim: a read
 * for a NAMED workspace takes that workspace's company; an unnamed read takes
 * the installed identity or the sole real company owning live workspaces. A
 * positional pick is never proof, so an unprovable caller sees nothing.
 */
function readerCompany(workspace: string | undefined): string | null {
  if (workspace) {
    const row = resolveWorkspaceRow(workspace);
    return row?.company_id ?? null;
  }
  const identity = installedCompanyIdentity();
  if (identity) return identity;
  return soleLiveCompany();
}

/**
 * Z08 (B1) — the company owning every live workspace, when exactly one company
 * owns live workspaces on this box. A single-company install (including a bare
 * test/fixture database) therefore resolves deterministically, and a box with
 * two real companies still returns null and holds rather than guessing.
 */
function soleLiveCompany(): string | null {
  try {
    const rows = queryAll<{ company_id: string | null }>(
      'SELECT DISTINCT company_id FROM workspaces WHERE archived_at IS NULL',
    ).filter((r) => !!r.company_id);
    return rows.length === 1 ? rows[0].company_id : null;
  } catch {
    return null;
  }
}

/** Build a provenance description string from create input (never holds secrets). */
function provenanceDescription(input: CreateAdCampaignInput, stageSlug: string): string {
  const lines = [
    `[fb-ad-run] stage=${stageSlug}`,
    `job_id=${input.job_id}`,
    `show=${input.show_name}`,
  ];
  if (input.owner) lines.push(`owner=${input.owner}`);
  if (input.department) lines.push(`department=${input.department}`);
  if (input.agent_id) lines.push(`source_agent=${input.agent_id}`); // provenance ONLY
  if (typeof input.money_ceiling_usd === 'number') lines.push(`money_ceiling_usd=${input.money_ceiling_usd}`);
  if (typeof input.estimated_cost_usd === 'number') lines.push(`estimated_cost_usd=${input.estimated_cost_usd}`);
  if (input.show_date) lines.push(`show_date=${input.show_date}`);
  return lines.join('\n');
}

/** Rebuild the StageRef list (non-epic cards) + parent epic id from the DB. */
function readStageRefs(jobId: string): { parentId: string | null; stages: StageRef[] } {
  const rows = queryAll<{ id: string; status: string; stage_slug: string | null }>(
    'SELECT id, status, stage_slug FROM tasks WHERE campaign_id = ? ORDER BY stage_slug',
    [jobId],
  );
  if (rows.length === 1 && runColumnIndex(rows[0].stage_slug) >= 0) {
    // One card per run: every column is that card.
    const { id, status } = rows[0];
    return { parentId: id, stages: RUN_COLUMNS.map(({ slug }) => ({ slug, id, status })) };
  }
  let parentId: string | null = null;
  const stages: StageRef[] = [];
  for (const r of rows) {
    if (r.stage_slug === EPIC_SLUG) {
      parentId = r.id;
    } else if (r.stage_slug) {
      stages.push({ slug: r.stage_slug, id: r.id, status: r.status });
    }
  }
  return { parentId, stages };
}

// ---------------------------------------------------------------------------
// D14 — Skill 75 typed completion contract at the server boundary
// ---------------------------------------------------------------------------

/** Trimmed-equality for identities; blank never matches (never self-approves). */
function sameIdentity(a: string | null | undefined, b: string | null | undefined): boolean {
  const x = (a ?? '').trim().toLowerCase();
  const y = (b ?? '').trim().toLowerCase();
  return x.length > 0 && x === y;
}

export interface CampaignContractResolution {
  contract: CampaignContract;
  /** Present when a contract marker exists but does not parse — FAIL-CLOSED. */
  markerError?: string;
}

/**
 * The campaign's typed contract/version, resolved in ONE place:
 *   1. the persisted marker in campaigns.description (explicit contract at
 *      create, or the canonical-stage inference recorded at create);
 *   2. absent marker → deterministic canonical-stage inference;
 *   3. anything else → `legacy` (every non-Skill-75 producer unchanged).
 * A malformed marker is reported as `markerError` and must refuse completion —
 * it is never silently downgraded to legacy behavior.
 */
export function resolveCampaignContract(jobId: string): CampaignContractResolution {
  const campaign = queryOne<{ description: string | null }>(
    'SELECT description FROM campaigns WHERE id = ?',
    [jobId],
  );
  const marker = parseContractMarker(campaign?.description ?? null);
  if (marker.malformed) {
    return {
      contract: LEGACY_CONTRACT,
      markerError: `campaigns.description carries an unparseable contract marker (${marker.malformed})`,
    };
  }
  if (marker.contract) return { contract: marker.contract };
  const { stages } = readStageRefs(jobId);
  return {
    contract: isCanonicalSkill75StageSet(stages.map((s) => s.slug))
      ? SKILL75_TYPED_CONTRACT
      : LEGACY_CONTRACT,
  };
}

/** Every typed Skill 75 envelope recorded against a campaign's cards. */
function loadCampaignEnvelopes(jobId: string): Skill75Envelope[] {
  let rows: { metadata: string | null }[] = [];
  try {
    rows = queryAll<{ metadata: string | null }>(
      `SELECT ta.metadata FROM task_activities ta
         JOIN tasks t ON t.id = ta.task_id
        WHERE t.campaign_id = ? AND ta.metadata IS NOT NULL
        ORDER BY ta.rowid`,
      [jobId],
    );
  } catch {
    return []; // fail-closed: unreadable evidence reads as missing evidence
  }
  const out: Skill75Envelope[] = [];
  for (const r of rows) {
    const env = parseSkill75Envelope(r.metadata);
    if (env) out.push(env);
  }
  return out;
}

/**
 * Reconcile the board's SELF-REPORTED agent rows against the native workflow
 * census. Self-reported rows never prove execution (spec 10.3: "Command Center
 * records are a projection and must reconcile to them") — so a missing or
 * unreadable native census is UNKNOWN, never zero, and raw observed counts are
 * reported unclamped.
 */
export interface BoardNativeReconciliation {
  status: 'reconciled' | 'mismatch' | 'unknown';
  /** Self-reported board agent rows (distinct claimed identities). */
  boardAgentRows: number;
  /** Workflow ids claimed by self-reported rows. */
  boardWorkflows: string[];
  /** The latest recorded native census, or null when none is readable. */
  native: Skill75NativeCensusEnvelope | null;
  differences: string[];
}

export function reconcileBoardAgentRows(jobId: string): BoardNativeReconciliation {
  const envelopes = loadCampaignEnvelopes(jobId);

  const claimedAgents = new Set<string>();
  const claimedWorkflows = new Set<string>();
  let anonymousRows = 0;

  for (const env of envelopes) {
    if (env.kind === 'agent_row') {
      claimedAgents.add(env.agent_id);
      claimedWorkflows.add(env.workflow_id);
    }
  }

  // Untyped self-reported board rows (activity_type 'spawned') count too — the
  // board's rows are what must reconcile, whichever shape they arrive in.
  try {
    const rows = queryAll<{ activity_type: string; agent_id: string | null; metadata: string | null }>(
      `SELECT ta.activity_type, ta.agent_id, ta.metadata FROM task_activities ta
         JOIN tasks t ON t.id = ta.task_id
        WHERE t.campaign_id = ?`,
      [jobId],
    );
    for (const r of rows) {
      if (r.activity_type !== 'spawned') continue;
      const env = parseSkill75Envelope(r.metadata);
      const claimed = env && env.kind === 'agent_row' ? env.agent_id : (r.agent_id ?? '').trim();
      if (claimed) claimedAgents.add(claimed);
      else anonymousRows += 1;
    }
  } catch {
    /* unreadable board rows stay counted from the typed envelopes only */
  }

  const boardAgentRows = claimedAgents.size + anonymousRows;

  // Latest native census by recorded time (rowid breaks ties).
  let native: Skill75NativeCensusEnvelope | null = null;
  for (const env of envelopes) {
    if (env.kind !== 'native_census') continue;
    if (!native || env.observed_at >= native.observed_at) native = env;
  }

  if (!native) {
    return {
      status: 'unknown',
      boardAgentRows,
      boardWorkflows: [...claimedWorkflows].sort(),
      native: null,
      differences: [
        `no readable native workflow census recorded (board shows ${boardAgentRows} self-reported agent row(s)) — ` +
          'self-reported rows are not proof of execution; missing/unreadable census is unknown, not zero',
      ],
    };
  }

  const differences: string[] = [];
  if (boardAgentRows !== native.agents_total) {
    differences.push(
      `board self-reported agent rows: ${boardAgentRows}; native census agents_total: ${native.agents_total} (raw observed, never clamped)`,
    );
  }
  if (native.per_workflow) {
    for (const wf of claimedWorkflows) {
      if (!(wf in native.per_workflow)) {
        differences.push(`board rows claim workflow '${wf}' which the native census does not list`);
      }
    }
  }

  return {
    status: differences.length === 0 ? 'reconciled' : 'mismatch',
    boardAgentRows,
    boardWorkflows: [...claimedWorkflows].sort(),
    native,
    differences,
  };
}

export interface Skill75CompletionReport {
  ok: boolean;
  /** Human-readable, actionable reasons completion is refused (empty when ok). */
  missing: string[];
  reconciliation: BoardNativeReconciliation;
}

/**
 * The Skill 75 completion contract, checked at the server boundary BEFORE any
 * completion state is written: required stage completion, revision-bound
 * approvals, independent reviewer evidence and final delivery evidence must
 * ALL be present, and the board's rows must reconcile to the native workflow
 * census. Unknown/malformed evidence is MISSING evidence (fail-closed) — an
 * epic marked done can never complete the campaign while required child stages
 * are incomplete or failed.
 */
export function checkSkill75Completion(
  jobId: string,
  opts: { actor: string; reviewer?: string | null },
): Skill75CompletionReport {
  const missing: string[] = [];

  // 1. Required stage completion — every required child stage done.
  const { parentId, stages } = readStageRefs(jobId);
  if (stages.length === 0) {
    missing.push('no required child stage cards exist for this campaign (the canonical stage mapping must be created first)');
  }
  const notDone = stages.filter((s) => s.status !== 'done');
  if (notDone.length > 0) {
    missing.push(
      `required stage(s) incomplete or failed: ${notDone.map((s) => `${s.slug}=${s.status}`).join(', ')}`,
    );
  }

  const envelopes = loadCampaignEnvelopes(jobId);

  // 2. Revision-bound approvals — every required artifact kind approved at its
  //    CURRENT revision. A changed/revised artifact invalidates its approval.
  const approvals = envelopes.filter((e): e is Skill75ApprovalEnvelope => e.kind === 'approval');
  for (const kind of SKILL75_REQUIRED_APPROVAL_KINDS) {
    const forKind = approvals
      .filter((e) => e.artifact_kind === kind)
      .sort((a, b) => a.revision - b.revision || a.decided_at.localeCompare(b.decided_at));
    if (forKind.length === 0) {
      missing.push(`revision-bound approval missing for artifact kind '${kind}'`);
      continue;
    }
    const currentRevision = forKind[forKind.length - 1].revision;
    const atCurrent = forKind.filter((e) => e.revision === currentRevision);
    const shas = new Set(
      atCurrent.map((e) => (e.sha256 ? e.sha256.toLowerCase() : null)).filter((s): s is string => !!s),
    );
    if (shas.size > 1) {
      missing.push(
        `artifact '${kind}' revision ${currentRevision} carries conflicting sha256 bindings — the approval binding is ambiguous`,
      );
      continue;
    }
    const latest = atCurrent[atCurrent.length - 1];
    if (latest.decision !== 'approved') {
      missing.push(
        `artifact '${kind}' revision ${currentRevision} is '${latest.decision}', not approved — a changed artifact invalidates its approval`,
      );
    }
  }

  // 3. Independent reviewer evidence — a recorded passing review whose reviewer
  //    is NOT the executing agent (or the completing move's own reviewer).
  //    Self-approval is rejected at the completion boundary exactly as the
  //    producer rejects it client-side (cc_sync SelfApprovalError): an actor may
  //    never approve their own done, and such a record never counts as evidence.
  if (opts.reviewer && sameIdentity(opts.reviewer, opts.actor)) {
    missing.push('actor may not approve own done (self-approval rejected)');
  }
  const independentReview = envelopes.some(
    (e) => e.kind === 'review' && e.verdict === 'pass' && !sameIdentity(e.reviewer, e.actor),
  );
  const incomingIndependent =
    !!opts.reviewer && !sameIdentity(opts.reviewer, opts.actor);
  if (!independentReview && !incomingIndependent) {
    missing.push(
      'independent reviewer evidence missing: no recorded review whose reviewer differs from the executing agent',
    );
  }

  // 4. Final delivery evidence — registered and REACHABLE on the epic card,
  //    through the existing evidence/reachability checks (never disabled).
  if (!parentId) {
    missing.push('epic card missing — no final delivery target');
  } else {
    const evidence = collectCompletionEvidence(parentId);
    if (!evidence.hasEvidence) {
      missing.push(
        `final delivery evidence missing or unreachable on the epic card: ${
          evidence.problems.join('; ') || 'no deliverable registered'
        }`,
      );
    }
  }

  // 5. Board projection must reconcile to the native workflow census —
  //    self-reported rows never prove execution.
  const reconciliation = reconcileBoardAgentRows(jobId);
  if (reconciliation.status === 'unknown') {
    missing.push(
      'native workflow census unknown — record a skill75 native_census envelope; unknown is not zero and self-reported rows prove nothing',
    );
  } else if (reconciliation.status === 'mismatch') {
    missing.push(`board/native counts disagree: ${reconciliation.differences.join('; ')}`);
  }

  return { ok: missing.length === 0, missing, reconciliation };
}

/**
 * Persist the move's durable evidence records (approval / review / evidence
 * text) as task_activities rows. "A board is a view of the run, never the only
 * copy of a decision or the result" — these rows are the copy the completion
 * guard reads; the board only projects them.
 */
function persistMoveEnvelopes(cardId: string, input: MoveAdStageInput, actor: string): void {
  const now = new Date().toISOString();
  const insert = (message: string, envelope: object | null) => {
    run(
      `INSERT INTO task_activities (id, task_id, agent_id, activity_type, message, metadata, created_at)
       VALUES (?, ?, NULL, 'comment', ?, ?, ?)`,
      [uuidv4(), cardId, message, envelope ? JSON.stringify(envelope) : null, now],
    );
  };

  if (input.approval) {
    const a = input.approval;
    insert(
      `skill75 approval: ${a.artifact_kind} rev ${a.revision} ${a.decision} by ${a.approver}`,
      a,
    );
  }

  const review: Skill75ReviewEnvelope | null =
    input.review ??
    (input.status === 'done' && input.reviewer
      ? {
          contract: 'skill75',
          version: 1,
          kind: 'review',
          reviewer: input.reviewer.trim(),
          actor,
          verdict: 'pass',
        }
      : null);
  if (review) {
    insert(`skill75 review: ${review.verdict} by ${review.reviewer} (actor ${review.actor})`, review);
  }

  const evidence = (input.evidence ?? '').trim();
  if (evidence) {
    insert(`completion evidence: ${evidence}`, null);
  }
}

// ---------------------------------------------------------------------------
// createAdCampaign — create-only, idempotent on job_id
// ---------------------------------------------------------------------------

export function createAdCampaign(input: CreateAdCampaignInput): CreateAdCampaignResult {
  const jobId = input.job_id;

  // Idempotency: campaign row already exists → return it, write nothing.
  // Z08 D7 — the early return must not disclose a FOREIGN campaign's stage
  // ids: the caller's company is derived exactly as on the create path
  // (named workspace, else installed identity / sole live company), and a
  // stored company_id that disagrees — or nested under a null-company
  // workspace — is refused like a 404. Legacy rows (company_id NULL) keep
  // their pre-Z08 answer.
  ensureCampaignCompanyColumn();
  const existing = queryOne<{ id: string; status: string; company_id: string | null }>(
    'SELECT id, status, company_id FROM campaigns WHERE id = ?',
    [jobId],
  );
  if (existing) {
    const expected = campaignCompany(input, resolveWorkspaceRow(input.workspace));
    const stored = existing.company_id;
    const sentinelStored = isSentinelCompanyId(stored);
    const nested = stored && !sentinelStored
      ? queryOne<{ id: string }>(
          `SELECT c.id FROM campaigns c JOIN workspaces w ON w.id = c.workspace_id
            WHERE c.id = ? AND w.company_id IS NOT NULL AND w.company_id <> ?`,
          [jobId, stored],
        )
      : null;
    if (nested || (stored && !sentinelStored && expected !== stored)) {
      throw new AdCampaignError(404, 'CAMPAIGN_NOT_FOUND', `No ad campaign for job ${jobId} in this company`);
    }
    const { parentId, stages } = readStageRefs(jobId);
    return { ok: true, created: false, campaign_id: jobId, parent_id: parentId, stages };
  }

  // Z08 (B1/B2) — every write below is bound to ONE company, derived from this
  // service call's authenticated context: the named workspace's own company
  // (or, for a run that names none, the box's active company). A campaign that
  // cannot be bound is REFUSED HERE, before the campaign row, the cards, the
  // events or the broadcast exist — a wrong-team campaign is not repairable
  // afterwards.
  // A supplied workspace must be LIVE and unambiguous; when it resolves, its
  // company is the run's company. An archived row and a two-row tie are both
  // holds, never a first-row pick.
  const workspaceRow = resolveWorkspaceRow(input.workspace);
  if (input.workspace && !workspaceRow) {
    throw new AdCampaignError(
      400,
      'WORKSPACE_NOT_RESOLVABLE',
      `workspace '${input.workspace}' is not a single live workspace on this box ` +
        '(archived, ambiguous, or absent)',
    );
  }
  const companyId = campaignCompany(input, workspaceRow);
  if (!companyId) {
    throw new AdCampaignError(
      400,
      'COMPANY_UNRESOLVED',
      'ad campaign needs a provable company: the request names no company and this box has no unique active company',
    );
  }
  // The resolved row IS the bound workspace: it was required live and unique
  // above, so there is no second lookup to disagree with it.
  const workspaceId = workspaceRow?.id ?? null;
  const department = input.department || 'marketing';
  const now = new Date().toISOString();

  // D14 — typed contract/version. Explicit wins; otherwise the canonical
  // Skill 75 stage set infers `skill75`; everything else is `legacy` and keeps
  // its exact pre-D14 behavior. The marker is persisted so completion-time
  // resolution never depends on re-guessing.
  const oneCard = isRunColumnList(input.stages);
  const contract: CampaignContract =
    input.contract ??
    (oneCard || isCanonicalSkill75StageSet((input.stages ?? DEFAULT_AD_STAGES).map((s) => s.slug))
      ? SKILL75_TYPED_CONTRACT
      : LEGACY_CONTRACT);
  const contractMarker = formatContractMarker(contract);

  // D14 — the run's canonical origin record, stamped onto every card. A
  // requester_session_key that is not an addressable gateway key is refused at
  // the boundary (never stored as a destination the delivery lane would fail on).
  const requesterSessionKey = input.requester_session_key
    ? normalizeRequesterSessionKey(input.requester_session_key)
    : null;
  if (input.requester_session_key && !requesterSessionKey) {
    throw new AdCampaignError(
      400,
      'REQUESTER_SESSION_KEY_INVALID',
      'requester_session_key must be an addressable gateway session key (agent:<agentId>:<peer>)',
    );
  }
  const requesterChannel = input.requester_channel?.trim() || null;
  const requesterChatId = input.requester_chat_id?.trim() || null;

  // Epic title/description use the optional title_prefix; 'FB Ad Run' default
  // keeps Skill 48 payloads (no title_prefix) byte-identical to before.
  const epicTitle = `${input.title_prefix ?? 'FB Ad Run'} — ${input.show_name}`;
  // The board says what actually ran: a Skill 75 drama campaign names itself;
  // every other producer keeps the exact pre-D14 wording, byte for byte.
  const epicRunLabel =
    contract.kind === 'skill75' ? 'Drama song ad run (Skill 75).' : 'Skill 48 Facebook ad run.';
  const epicDescription = `${input.owner ? `${epicRunLabel} owner=${input.owner}` : epicRunLabel}\n${contractMarker}`;

  // Build the card list: epic parent first, then one card per stage.
  const stageList = input.stages && input.stages.length > 0 ? input.stages : DEFAULT_AD_STAGES;
  // A Drama Studio run gets one card, and it starts in the first of its seven columns.
  const mainSlug = oneCard ? RUN_COLUMNS[0].slug : EPIC_SLUG;
  const cardsToInsert: Array<{ id: string; slug: string; title: string }> = [];
  cardsToInsert.push({
    id: uuidv4(),
    slug: mainSlug,
    title: epicTitle,
  });
  for (const stage of oneCard ? [] : stageList) {
    cardsToInsert.push({
      id: uuidv4(),
      slug: stage.slug,
      title: stage.title || `${input.show_name} — ${stage.slug}`,
    });
  }

  const insertedTasks: Task[] = [];

  transaction(() => {
    // Z08 (B4) — the campaign row carries the same company the cards do, so a
    // later read by campaign id (getAdCampaign, attention, report-back) keeps
    // the binding the create decided. The column is lazy (added by
    // ensureCampaignCompanyColumn, the same helper the board feed uses).
    ensureCampaignCompanyColumn();
    // 1. Parent campaign row (FK target for tasks.campaign_id) — must exist first.
    run(
      `INSERT INTO campaigns (id, name, description, status, department_ids, start_date, target_date, workspace_id, company_id, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        jobId,
        epicTitle,
        epicDescription,
        'active',
        JSON.stringify([]),
        null,
        input.show_date || null,
        workspaceId,
        companyId,
        now,
        now,
      ],
    );

    // 2. One card per stage (+ epic parent). All start in `backlog`,
    //    assigned_agent_id NULL (FK-safe), provenance in description. D14: each
    //    card carries the run's canonical origin record so report-back can
    //    return to the recorded requester conversation.
    for (const card of cardsToInsert) {
      run(
        `INSERT INTO tasks (id, title, description, status, priority, assigned_agent_id, created_by_agent_id, workspace_id, business_id, department, campaign_id, stage_slug, requester_channel, requester_chat_id, requester_session_key, source, created_at, updated_at)
         VALUES (?, ?, ?, 'backlog', 'medium', NULL, NULL, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          card.id,
          card.title,
          card.slug === mainSlug
            ? `${provenanceDescription(input, card.slug)}\n${contractMarker}`
            : provenanceDescription(input, card.slug),
          workspaceId,
          department,
          jobId,
          card.slug,
          requesterChannel,
          requesterChatId,
          requesterSessionKey,
          AD_CAMPAIGN_SOURCE,
          now,
          now,
        ],
      );

      // Legacy events row (live feed / existing queries) — mirrors createTaskCore.
      run(
        `INSERT INTO events (id, type, agent_id, task_id, message, created_at)
         VALUES (?, 'task_created', NULL, ?, ?, ?)`,
        [uuidv4(), card.id, `Ad card created: ${card.title}`, now],
      );

      // DEC8 D7: the pin runs inside the same transaction, BEFORE the row is
      // read for broadcast, so the SSE payload already carries the persona.
      pinAdCardPersona(card.id, department, companyId, input.persona_decision ?? null);
      const taskRow = queryOne<Task>('SELECT * FROM tasks WHERE id = ?', [card.id]);
      if (taskRow) insertedTasks.push(taskRow);
    }
  });

  // SSE broadcast AFTER the transaction commits (no broadcasts on rollback).
  // W3QC-01 — broadcast() auto-scopes each card to its company.
  for (const t of insertedTasks) {
    broadcast({ type: 'task_created', payload: t });
  }

  const { parentId, stages } = readStageRefs(jobId);
  return { ok: true, created: true, campaign_id: jobId, parent_id: parentId, stages, title_prefix: input.title_prefix };
}

// ---------------------------------------------------------------------------
// moveAdStage — move ONE stage card through the lifecycle via transition()
// ---------------------------------------------------------------------------

export async function moveAdStage(jobId: string, input: MoveAdStageInput): Promise<Task> {
  const actor = input.actor || 'skill48';
  const reason = input.reason ?? undefined;

  const runCard =
    runColumnIndex(input.stage_slug) >= 0
      ? asRunCard(queryAll<Task>('SELECT * FROM tasks WHERE campaign_id = ?', [jobId]))
      : null;
  const card = runCard ?? queryOne<{ id: string; status: string; title: string }>(
    'SELECT id, status, title FROM tasks WHERE campaign_id = ? AND stage_slug = ?',
    [jobId, input.stage_slug],
  );
  if (!card) {
    throw new AdCampaignError(404, 'CARD_NOT_FOUND', `No card for job ${jobId} stage ${input.stage_slug}`);
  }

  // Z08 D7 — a move against another company's campaign is a 404, never a
  // cross-company stage change. Legacy rows (company_id NULL) keep the
  // pre-Z08 behaviour; a provable caller company must agree with the row.
  ensureCampaignCompanyColumn();
  const campaignRow = queryOne<{ company_id: string | null }>(
    'SELECT company_id FROM campaigns WHERE id = ?',
    [jobId],
  );
  if (campaignRow?.company_id && !isSentinelCompanyId(campaignRow.company_id)) {
    const expected = readerCompany(undefined);
    const nested = queryOne<{ id: string }>(
      `SELECT c.id FROM campaigns c JOIN workspaces w ON w.id = c.workspace_id
        WHERE c.id = ? AND w.company_id IS NOT NULL AND w.company_id <> ?`,
      [jobId, campaignRow.company_id],
    );
    if (nested || !expected || expected !== campaignRow.company_id) {
      throw new AdCampaignError(404, 'CARD_NOT_FOUND', `No card for job ${jobId} stage ${input.stage_slug}`);
    }
  }

  const now = new Date().toISOString();
  if (runCard) return moveRunCard(jobId, runCard, input, actor, now);

  // ── D14: Skill 75 contract resolution (used at the completion boundary) ────
  const resolution = resolveCampaignContract(jobId);
  const isSkill75 = resolution.contract.kind === 'skill75';
  const reviewerText = (input.reviewer ?? '').trim();

  if (input.status === 'blocked') {
    // Mirror the repo's blocked-column gate: a structured reason + a human ask.
    if (!input.blocked_reason || !VALID_BLOCKED_REASONS.has(input.blocked_reason)) {
      throw new AdCampaignError(
        400,
        'BLOCKED_REASON_REQUIRED',
        `status=blocked requires blocked_reason ∈ {decision,approval,credential,payment}`,
      );
    }
    // isBlankAsk also rejects a rendered placeholder ("(no ask specified)") — a
    // stage card parked on a human with a placeholder ask is unanswerable-forever
    // exactly like one with no ask. See src/lib/blocked-ask.ts.
    if (isBlankAsk(input.ask)) {
      throw new AdCampaignError(400, 'ASK_REQUIRED', 'status=blocked requires a non-empty ask');
    }
    run(
      'UPDATE tasks SET blocked_reason = ?, blocked_on_human = ?, ask = ?, last_progress_at = ? WHERE id = ?',
      [input.blocked_reason, input.blocked_on_human || 'operator', input.ask, now, card.id],
    );

    // F10 (a) — the producer already asked this in the client's chat. Open the
    // question on the card so an answer on EITHER side lands on a real record,
    // and CLAIM the push up front so the chokepoint below (which opens-or-finds
    // this same row and then pushes it) finds it already claimed and sends
    // nothing. Without this the client was asked twice for every Skill 75 stop.
    // Refused for operator faults/archived cards (openOwnerQuestion says no) —
    // those fall through to the chokepoint's own SYSTEM lane, exactly as before.
    if (input.asked_in_chat) {
      const opened = openOwnerQuestion({
        taskId: card.id,
        kind: 'owner_block',
        question: input.ask!,
        recommendation: buildOwnerBlockRecommendation(input.ask, card.title),
      });
      if (opened.ok && claimPush(opened.row.id, now)) {
        run('UPDATE owner_questions SET push_delivery = ? WHERE id = ?', ['asked_in_chat', opened.row.id]);
      }
    }

    const updated = await transition(card.id, 'blocked', { actor, reason, operatorOverride: true });
    // NO-SILENT-STOP: a stage card parked on a named human is a card that will not
    // move again until that human acts — a permanent stop by any definition, and
    // until now one that told nobody. The producer that called this API knows;
    // the person named in `blocked_on_human` did not. The chokepoint stamps the
    // claim and sends exactly one notice, on the lane that person belongs to.
    // applyBlock:false — the transition and the block_* metadata landed above.
    await stopCardPermanently({
      taskId: card.id,
      source: actor,
      reason:
        `This step is waiting on a person before it can go any further` +
        `${input.blocked_reason ? ` (${input.blocked_reason})` : ''}. ` +
        `Nothing else will happen on it until that is answered.`,
      needs: input.ask ?? 'Answer the question on the card so the work can continue.',
      audience: (input.blocked_on_human || 'operator') === 'owner' ? 'OWNER' : 'SYSTEM',
      machineDetail: reason ?? `stage stage parked: ${input.blocked_reason}`,
      applyBlock: false,
    });
    // MR-30 — snapshot the block metadata so the history survives the unblock
    // (the blocked_* columns are cleared when the card leaves blocked). Gated
    // on a genuine entry into blocked: transition() is idempotent for same-
    // state, so a re-sent block on an already-blocked card writes no duplicate
    // history row.
    if (card.status !== 'blocked') {
      recordBlockEvent({
        taskId: card.id,
        blockReason: input.blocked_reason,
        blockNeeds: input.ask ?? null,
        blockAudience: (input.blocked_on_human || 'operator') === 'owner' ? 'OWNER' : 'SYSTEM',
        blockedOnHuman: input.blocked_on_human || 'operator',
        ask: input.ask ?? null,
        actor,
      });
    }
    persistMoveEnvelopes(card.id, input, actor);
    return updated;
  }

  // Leaving blocked → clear the blocked columns first (back to a clean card).
  // (input.status is already narrowed to non-'blocked' here: the blocked branch
  // above returns early, so reaching this point means status !== 'blocked'.)
  if (card.status === 'blocked') {
    // Clear ALL SIX block-metadata columns, not just the human-block trio.
    // B3 (parity with tasks/[id]/route.ts): also NULL the SYSTEM block-metadata
    // columns (block_reason / block_needs / block_audience) the QC-scorer and
    // stuck-in-progress sweep write. Leaving them populated made an unblocked
    // campaign card still read as SYSTEM-blocked on the board and in audience
    // routing. All six clear in the SAME UPDATE so the unblock is atomic.
    run(
      `UPDATE tasks
          SET blocked_reason = NULL, blocked_on_human = NULL, ask = NULL,
              block_reason = NULL, block_needs = NULL, block_audience = NULL,
              blocked_notice_sent_at = NULL
        WHERE id = ?`,
      [card.id],
    );
  }

  const updated = await transition(card.id, input.status, { actor, reason, operatorOverride: true });

  // Durable decision/evidence records — the board is only a view of these.
  persistMoveEnvelopes(card.id, input, actor);

  // F10 (b) — the card left blocked WITH an approval record: the client
  // approved in chat (or on the card, which is the same decision recorded in
  // the same place), so its owner question is answered. Closing it here stops
  // the 24-hour reminder ladder from nagging about a question already answered
  // (the exact defect Fable named in the Skill 75 report, section 2.4 item 4).
  // answer_source='chat': the approval arrives from the producer's chat lane,
  // which is where the client actually said yes. Same claim as
  // closeOpenOwnerBlockQuestion, minus the 'board' attribution.
  if (card.status === 'blocked' && input.approval) {
    const a = input.approval;
    run(
      `UPDATE owner_questions
          SET answered_at = ?, answer = ?, answer_source = 'chat'
        WHERE task_id = ? AND kind = 'owner_block' AND answered_at IS NULL`,
      [
        now,
        `${a.decision} in chat: ${a.artifact_kind} rev ${a.revision} by ${a.approver}`,
        card.id,
      ],
    );
  }

  // Epic done ⇒ the whole run is complete; reflect it on the campaign row.
  //
  // D14 — THE COMPLETION BOUNDARY, amended by F10 (d). The epic card's own
  // transition follows the unchanged lifecycle rules (legal map, FIX 25
  // reachable-evidence gate). What changed here: the CAMPAIGN completion claim
  // for a Skill 75 run NO LONGER refuses with 422 when the five-proof evidence
  // set is incomplete. A Skill 75 client approves in the chat the run lives in
  // — delivery already happened there — so demanding the Command Center's own
  // completion contract would refuse a finished order (Fable: "Do not make
  // Skill 75 satisfy the five-proof completion contract"). Every missing item
  // is still computed and still lands on the card, as a WARNING anyone reading
  // the board can see. A malformed contract marker stays a hard refusal: that
  // is a corrupt record, not missing proof.
  if (input.stage_slug === EPIC_SLUG && input.status === 'done') {
    if (resolution.markerError) {
      recordCompletionRefusal(card.id, resolution.markerError);
      throw new AdCampaignError(
        422,
        'CONTRACT_MARKER_INVALID',
        `campaign completion refused: ${resolution.markerError}`,
      );
    }
    if (isSkill75) {
      const report = checkSkill75Completion(jobId, { actor, reviewer: reviewerText });
      if (!report.ok) recordCompletionWarning(card.id, report.missing);
    }
    run('UPDATE campaigns SET status = ?, updated_at = ? WHERE id = ?', ['complete', now, jobId]);
  }

  return updated;
}

/**
 * F10 (d) — the durable WARNING a Skill 75 completion lands when the board's
 * own proof set is incomplete. Same row shape as the refusal (so anything that
 * reads completion records keeps working), `comment` instead of `error` (this
 * is not a failure), and a metadata tag the board and tests can key on.
 */
function recordCompletionWarning(taskId: string, missing: string[]): void {
  try {
    run(
      `INSERT INTO task_activities (id, task_id, agent_id, activity_type, message, metadata, created_at)
       VALUES (?, ?, NULL, 'comment', ?, ?, ?)`,
      [
        uuidv4(),
        taskId,
        `skill75 completion warning — the run completed with proof missing from the board: ${missing.join(' | ')}`,
        JSON.stringify({ skill75_completion_warning: true, missing }),
        new Date().toISOString(),
      ],
    );
  } catch {
    /* best-effort: the completion itself already landed */
  }
}

/** Durable record of a refused campaign completion (the board shows WHY). */
function recordCompletionRefusal(taskId: string, detail: string): void {
  try {
    run(
      `INSERT INTO task_activities (id, task_id, agent_id, activity_type, message, metadata, created_at)
       VALUES (?, ?, NULL, 'error', ?, NULL, ?)`,
      [uuidv4(), taskId, `skill75 completion refused — ${detail}`, new Date().toISOString()],
    );
  } catch {
    /* best-effort: the 422 refusal itself is the authoritative signal */
  }
}

// ---------------------------------------------------------------------------
// getAdCampaign — poll helper
// ---------------------------------------------------------------------------

export interface AdCampaignReadScope {
  /** Workspace the caller names (its company is the read context). */
  workspace?: string;
  /** Company the caller claims outright; must agree with the row. */
  companyId?: string | null;
}

/**
 * Z08 D7 — one read door for every caller. The campaign row is returned only
 * when the caller's provable company (named workspace, else installed
 * identity / sole live company) agrees with `campaigns.company_id`; a
 * mismatch, an unprovable caller, or a campaign nested under a
 * null-company workspace whose stored company disagrees is a 404 — never
 * another company's payload. Legacy rows (company_id NULL) keep their
 * pre-Z08 answer.
 */
export function getAdCampaign(
  jobId: string,
  scope?: AdCampaignReadScope,
): { campaign: unknown | null; cards: Task[] } {
  ensureCampaignCompanyColumn();
  const row = queryOne<{ company_id: string | null; workspace_id: string | null }>(
    'SELECT company_id, workspace_id FROM campaigns WHERE id = ?',
    [jobId],
  );
  if (!row) return { campaign: null, cards: [] };
  const stored = row.company_id;
  if (stored && !isSentinelCompanyId(stored)) {
    const claimed = (scope?.companyId ?? '').trim() || null;
    const expected = claimed ?? readerCompany(scope?.workspace);
    const nested = queryOne<{ id: string }>(
      `SELECT c.id FROM campaigns c JOIN workspaces w ON w.id = c.workspace_id
        WHERE c.id = ? AND w.company_id IS NOT NULL AND w.company_id <> ?`,
      [jobId, stored],
    );
    if (nested || !expected || expected !== stored) return { campaign: null, cards: [] };
  }
  const campaign = queryOne<object>('SELECT * FROM campaigns WHERE id = ?', [jobId]) ?? null;
  const cards = queryAll<Task>(
    'SELECT * FROM tasks WHERE campaign_id = ? ORDER BY stage_slug',
    [jobId],
  );
  const runCard = asRunCard(cards);
  return { campaign: campaign && runCard ? { ...campaign, run_card: readRunCard(runCard) } : campaign, cards };
}

/**
 * F10 (c) — each campaign card's client question, answer, source and time.
 *
 * The card is where a Skill 75 client's question lives once the producer has
 * parked it (F11), so the board has to be able to READ it, not just the
 * question store. One read, scoped to this campaign, newest first per card.
 * Empty for a campaign with no questions — never an error.
 */
export interface AdCardQuestion {
  card_id: string;
  stage_slug: string | null;
  kind: string;
  question: string;
  answer: string | null;
  answer_source: string | null;
  asked_at: string;
  answered_at: string | null;
  /** The engine's own id of the question, when it was answered on a run's one card. */
  decision_id: string | null;
}

export function listAdCardQuestions(jobId: string): AdCardQuestion[] {
  try {
    return queryAll<AdCardQuestion>(
      `SELECT q.task_id AS card_id, t.stage_slug AS stage_slug, q.kind, q.question,
              q.answer, q.answer_source, q.asked_at, q.answered_at, q.target_ref AS decision_id
         FROM owner_questions q
         JOIN tasks t ON t.id = q.task_id
        WHERE t.campaign_id = ?
        ORDER BY q.asked_at DESC`,
      [jobId],
    );
  } catch {
    return []; // pre-migration box: no question store means no questions, not a 500
  }
}

export { TransitionError };
