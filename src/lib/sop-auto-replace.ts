/**
 * Track S — Auto-research and auto-replace deleted SOPs.
 *
 * Flow:
 *   1. Operator soft-deletes a SOP that has impacted tasks.
 *   2. The DELETE handler calls `enqueueAutoReplace(deletedSopId)` which
 *      checks the recursive-safety cap and either:
 *        a. Runs the research synchronously and writes an
 *           `auto-generated-pending-review` proposal, OR
 *        b. Writes an `escalated` row + Telegram alert when the safety cap
 *           is hit (>= 3 attempts on the same slug in the last 7 days).
 *   3. Operator approves on `/sops/proposals` → atomically inserts a v2
 *      SOP and re-points every task referencing the deleted v1.
 *
 * Side-effects (web research, Gemini, Telegram) are gated by env vars so tests
 * can run end-to-end on fixtures at $0 cost.
 */

import { v4 as uuidv4 } from 'uuid';
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { queryAll, queryOne, run, transaction } from '@/lib/db';
import { parseAndValidateSteps, type SOP, type SOPStep } from '@/lib/sops';
import { sopDepartmentFields } from '@/lib/sop-departments';
import { researchForSop, NO_RESEARCH_SOURCE_LINE, type ResearchResultItem } from '@/lib/research/sop-research';
import { geminiGenerate } from '@/lib/gemini';
import { assertNoFixtureDerivedServerWrite } from '@/lib/fixture-guard';

export interface AutoReplaceProposalRow {
  id: string;
  proposed_name: string;
  proposed_department: string | null;
  draft_steps: string;
  based_on_task_ids: string;
  evidence_summary: string | null;
  status: 'pending' | 'approved' | 'rejected' | 'auto-generated-pending-review' | 'escalated' | 'auto-authored-filed';
  created_at: string;
  reviewed_at: string | null;
  reviewed_by: string | null;
  approved_sop_id: string | null;
  replaces_sop_id: string | null;
  confidence: number | null;
  auto_research_attempts: number;
  research_sources: string | null;
}

export interface AutoReplaceResult {
  proposal_id: string;
  status: AutoReplaceProposalRow['status'];
  attempts: number;
  escalated: boolean;
  notified: boolean;
}

export const WORKSPACE_BASE = process.env.OPENCLAW_WORKSPACE_PATH || '/data/.openclaw/workspace';

export function safeReadWorkspaceFile(filename: string): string {
  // Workspace files live outside the Next.js sandbox on the VPS. Try direct
  // fs read first (dev path), fall back to `cat` via execFileSync when
  // Node lacks direct read permission (prod sandbox).
  const full = path.join(WORKSPACE_BASE, filename);
  try {
    return fs.readFileSync(full, 'utf8');
  } catch {
    try {
      return execFileSync('cat', [full], { encoding: 'utf8', timeout: 5_000 });
    } catch {
      return ''; // graceful — voice context is optional
    }
  }
}

export function readSoulAndUser(): { soul: string; user: string } {
  return {
    soul: safeReadWorkspaceFile('SOUL.md').slice(0, 8_000),
    user: safeReadWorkspaceFile('USER.md').slice(0, 4_000),
  };
}

export function buildResearchQueryForSOP(sop: SOP): string {
  const year = new Date().getFullYear();
  // WS6: research the CRAFT ("presentations"), not the home ("creative-media") —
  // `department` is the home after migration 188, `specialty` is the craft.
  const dept = sop.specialty || sop.department || '';
  return `${dept} ${sop.name} best practices ${year}`.trim();
}

/**
 * Generic synthesis prompt builder — handles both the Track S delete case and
 * the 2.12 dispatch-time new-SOP-authoring case.
 *
 * When `noV1` is true (dispatch-time case) the "deleted v1" section is
 * replaced with a positive mandate: author a brand-new SOP for this role/dept
 * Research is BEST-EFFORT, not mandatory: `researchResults` may be empty when
 * no provider has a key on this box (see src/lib/research/sop-research.ts).
 * The prompt then says so plainly and asks for an un-cited but honest draft,
 * rather than inviting the model to invent citations to satisfy a mandate.
 */
export function buildSynthesisPrompt(opts: {
  /** Track S: the deleted SOP to replace (requires noV1=false or omitted). */
  deletedSop?: SOP;
  soul: string;
  user: string;
  researchResults: ResearchResultItem[];
  researchAnswer?: string;
  /** 2.12 dispatch path: no v1 exists, author from scratch. */
  noV1?: boolean;
  /** 2.12 dispatch path: dept + role hints for the mandate. */
  deptSlug?: string;
  agentRoleSlug?: string;
  taskTitle?: string;
}): string {
  const { deletedSop, soul, user, researchResults, researchAnswer, noV1, deptSlug, agentRoleSlug, taskTitle } = opts;
  const hasResearch = researchResults.length > 0;
  const research = hasResearch
    ? researchResults
        .slice(0, 5)
        .map((r, i) => `[${i + 1}] ${r.title}\n${r.url}\n${(r.snippet || '').slice(0, 600)}`)
        .join('\n\n')
    : `(${NO_RESEARCH_SOURCE_LINE}. Do NOT invent citations — write from established practice and keep confidence honest.)`;

  const v1Section = noV1
    ? [
        `### Authoring mandate (NEW SOP)`,
        `You are authoring a BRAND NEW SOP for department: "${deptSlug || 'unknown'}"${agentRoleSlug ? `, role: "${agentRoleSlug}"` : ''}.`,
        taskTitle ? `Triggered by task: "${taskTitle}"` : '',
        hasResearch
          ? `RESEARCH GROUNDING: prefer current best practices from authoritative sources ` +
            `(McKinsey, HBR, IBISWorld, Statista, or equivalent). Each step should cite or ` +
            `reference at least one of the sources provided below.`
          : `NO WEB RESEARCH WAS AVAILABLE on this box. Write from established professional ` +
            `practice and cite NOTHING you were not given.`,
        `Do not fabricate citations. Your confidence score should reflect source quality.`,
      ].filter(Boolean).join('\n')
    : [
        `### Deleted v1 (the operator rejected this; produce a DIFFERENT approach)`,
        `Name: ${deletedSop?.name || 'unknown'}`,
        `Department: ${deletedSop?.department || 'n/a'}`,
        `Steps JSON: ${deletedSop?.steps || '[]'}`,
      ].join('\n');

  return [
    noV1
      ? `You are authoring a new SOP from scratch.`
      : `You are drafting a v2 SOP to replace one an operator just deleted.`,
    `Your output MUST be a single JSON object matching this schema (no markdown, no commentary):`,
    `{`,
    `  "name": "string",`,
    `  "description": "string",`,
    `  "department": "string",`,
    `  "task_keywords": "comma,separated,keywords",`,
    `  "success_criteria": "string",`,
    `  "steps": [ { "name": "string", "checklist": ["string"], "success_criteria": "string" } ],`,
    `  "confidence": 0.0-1.0`,
    `}`,
    ``,
    v1Section,
    ``,
    `### Client voice (SOUL.md excerpt)`,
    soul ? soul : '(no SOUL.md available; use a neutral professional tone)',
    ``,
    `### Client values / operator (USER.md excerpt)`,
    user ? user : '(no USER.md available)',
    ``,
    `### Research results`,
    researchAnswer ? `Summary: ${researchAnswer}\n` : '',
    research,
    ``,
    `### Drafting rules`,
    `1. Steps must be concrete, sequenced, and actionable, not platitudes.`,
    `2. Each step has a checklist of 2-5 atomic items and a success_criteria sentence.`,
    `3. Match the client's voice. If SOUL.md is empty, default to plain professional English.`,
    noV1
      ? `4. Author a complete, actionable SOP that a non-expert could follow step-by-step.`
      : `4. Produce a DIFFERENT approach from the deleted v1; assume v1 failed for some reason.`,
    `5. Confidence is your honest 0-1 estimate based on how grounded the research was.`,
    `6. Output the JSON object only. No prose, no markdown fences.`,
  ].join('\n');
}

export interface DraftedSOP {
  name: string;
  description?: string;
  department?: string;
  task_keywords?: string;
  success_criteria?: string;
  steps: SOPStep[];
  confidence?: number;
}

export function parseDraftedSOP(raw: string): DraftedSOP {
  // Strip ```json``` fences Gemini sometimes emits despite response_mime_type.
  const cleaned = raw
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/```\s*$/i, '')
    .trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new Error(`Synthesizer returned non-JSON: ${(err as Error).message}`);
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new Error('Synthesizer output must be a JSON object');
  }
  const p = parsed as Record<string, unknown>;
  if (typeof p.name !== 'string' || !p.name.trim()) {
    throw new Error('Synthesizer output missing required field: name');
  }
  const steps = parseAndValidateSteps(p.steps);
  const confidence = typeof p.confidence === 'number' ? Math.max(0, Math.min(1, p.confidence)) : null;
  return {
    name: p.name.trim(),
    description: typeof p.description === 'string' ? p.description : undefined,
    department: typeof p.department === 'string' ? p.department : undefined,
    task_keywords: typeof p.task_keywords === 'string' ? p.task_keywords : undefined,
    success_criteria: typeof p.success_criteria === 'string' ? p.success_criteria : undefined,
    steps,
    confidence: confidence ?? undefined,
  };
}

// ---------------------------------------------------------------------------
// QC-07 — grounding gate for the SOP auto-file path.
//
// A drafted SOP that the LLM QC self-scores >= 8.5 can still be a fluent
// hallucination. Before a draft is filed as QC-AUTHORITATIVE (status
// 'auto-authored-filed', consumed downstream as ground truth) it must clear a
// grounding gate: real research must have happened, the model's own confidence
// must clear a floor, and the draft's steps must be anchored to that research
// (citation markers and/or lexical entailment against the corpus). This is a
// deterministic, $0 entailment proxy — no extra model call — so it is stable
// under fixtures and cannot itself hallucinate.
// ---------------------------------------------------------------------------

/** Minimum model-reported confidence for the auto-file (QC-authoritative) path. */
export const AUTO_FILE_CONFIDENCE_FLOOR = 0.7;

/**
 * Steps below this anchored-fraction are flagged as weakly grounded. It is a
 * WARN signal (surfaced in the verdict + evidence), NOT a hard block, because a
 * genuinely grounded SOP can legitimately phrase steps without echoing corpus
 * terms. The hard blocks are: no research, sub-floor confidence, no steps, and
 * ZERO anchored steps (pure hallucination — see groundDraftedSOP).
 */
export const AUTO_FILE_GROUNDED_STEP_FRACTION = 0.5;

const GROUNDING_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'your', 'their',
  'have', 'will', 'been', 'being', 'which', 'when', 'then', 'than', 'each',
  'must', 'should', 'ensure', 'confirm', 'document', 'verify', 'review',
  'complete', 'within', 'before', 'after', 'using', 'based', 'step', 'steps',
  'sop', 'client', 'clients', 'approved', 'approval', 'received', 'required',
]);

function significantTerms(text: string): string[] {
  const out = new Set<string>();
  for (const raw of (text || '').toLowerCase().split(/[^a-z0-9]+/)) {
    if (raw.length >= 4 && !GROUNDING_STOPWORDS.has(raw)) out.add(raw);
  }
  return Array.from(out);
}

export interface GroundingVerdict {
  /** true when the draft clears every hard auto-file grounding requirement. */
  grounded: boolean;
  /** human/audit-readable summary. */
  reason: string;
  /** 0-1 fraction of steps anchored to the research corpus. */
  groundedStepFraction: number;
  /** true when groundedStepFraction is below AUTO_FILE_GROUNDED_STEP_FRACTION. */
  weaklyGrounded: boolean;
  /** model-reported confidence (0-1) or null. */
  confidence: number | null;
  /** step names with no anchor to the research corpus. */
  ungroundedSteps: string[];
  /** number of research results the draft was researched against. */
  researchCount: number;
}

/**
 * Compute the grounding verdict for a drafted SOP against its research.
 * A step is "anchored" when it carries a citation marker ([n]-style or a source
 * domain) OR shares >= 1 significant term with the research corpus.
 *
 * `researchUnavailable` says NO provider had a key on this box, which is not
 * the same fault as a provider that answered with nothing. With no corpus in
 * existence there is nothing to anchor against, so the two corpus-dependent
 * blocks below would condemn every draft on such a box and no SOP could ever
 * be authored there. They are skipped in that case; the confidence floor and
 * the has-steps block still apply, and the SOP records that it has no sources.
 */
export function groundDraftedSOP(
  drafted: Pick<DraftedSOP, 'steps' | 'success_criteria' | 'confidence'>,
  researchResults: ResearchResultItem[],
  opts: { researchUnavailable?: boolean } = {},
): GroundingVerdict {
  const confidence = typeof drafted.confidence === 'number' ? drafted.confidence : null;
  const results = Array.isArray(researchResults) ? researchResults : [];
  const researchCount = results.length;

  // Build the research corpus term set + citable source domains.
  const corpus = new Set<string>();
  const domains: string[] = [];
  for (const r of results) {
    for (const t of significantTerms(`${r.title || ''} ${r.snippet || ''}`)) corpus.add(t);
    try {
      const host = new URL(r.url).hostname.replace(/^www\./, '').toLowerCase();
      if (host && !domains.includes(host)) domains.push(host);
    } catch { /* non-URL source — ignore */ }
  }

  const steps = Array.isArray(drafted.steps) ? drafted.steps : [];
  const ungroundedSteps: string[] = [];
  let anchored = 0;
  for (const step of steps) {
    const stepText = [
      step?.name,
      Array.isArray(step?.checklist) ? step.checklist.join(' ') : '',
      step?.success_criteria,
    ].filter(Boolean).join(' ');
    const lower = stepText.toLowerCase();
    const hasCitationMarker =
      /\[\d+\]/.test(stepText) || domains.some((d) => lower.includes(d));
    let overlaps = false;
    for (const t of significantTerms(stepText)) {
      if (corpus.has(t)) { overlaps = true; break; }
    }
    if (hasCitationMarker || overlaps) anchored++;
    else ungroundedSteps.push(step?.name || '(unnamed step)');
  }

  const groundedStepFraction = steps.length > 0 ? anchored / steps.length : 0;
  const weaklyGrounded = steps.length > 0 && groundedStepFraction < AUTO_FILE_GROUNDED_STEP_FRACTION;

  // HARD blocks — these mean the draft is NOT safe to become QC-authoritative:
  const blocks: string[] = [];
  const noCorpus = Boolean(opts.researchUnavailable);
  if (!noCorpus && researchCount < 1) blocks.push('no research results (nothing to ground against)');
  if (confidence === null) blocks.push('draft reported no confidence score');
  else if (confidence < AUTO_FILE_CONFIDENCE_FLOOR) {
    blocks.push(`confidence ${confidence.toFixed(2)} < floor ${AUTO_FILE_CONFIDENCE_FLOOR}`);
  }
  if (steps.length === 0) blocks.push('draft has no steps');
  // Zero anchored steps against real research = fluent hallucination.
  else if (!noCorpus && anchored === 0) blocks.push('no step is anchored to any research result (ungrounded)');

  const grounded = blocks.length === 0;
  const gradeNote = weaklyGrounded
    ? ` (weakly grounded: only ${(groundedStepFraction * 100).toFixed(0)}% of steps anchored)`
    : '';
  return {
    grounded,
    reason: grounded
      ? noCorpus
        ? `grounded (no research provider on this box): ${steps.length} steps, confidence ${confidence?.toFixed(2)}, 0 sources`
        : `grounded: ${anchored}/${steps.length} steps anchored, confidence ${confidence?.toFixed(2)}, ${researchCount} sources${gradeNote}`
      : `NOT auto-file-grounded: ${blocks.join('; ')}`,
    groundedStepFraction,
    weaklyGrounded,
    confidence,
    ungroundedSteps,
    researchCount,
  };
}

export function getRecentAttemptCount(deletedSop: SOP): number {
  // "Same slug" = same department + name match within the last 7 days.
  // Counts both successful auto-research proposals AND rejected ones —
  // a rejected proposal still consumed research + Gemini budget.
  const namePattern = `%${deletedSop.name.split(/\s+/).slice(0, 3).join(' ')}%`;
  const row = queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM sop_proposals
       WHERE proposed_department = ?
         AND proposed_name LIKE ?
         AND created_at > datetime('now', '-7 days')
         AND status IN ('auto-generated-pending-review', 'rejected', 'escalated')`,
    [deletedSop.department, namePattern]
  );
  return row?.n ?? 0;
}

function countImpactedTasks(sopId: string): number {
  const row = queryOne<{ n: number }>(
    'SELECT COUNT(*) AS n FROM tasks WHERE sop_id = ?',
    [sopId]
  );
  return row?.n ?? 0;
}

// ---------------------------------------------------------------------------
// Telegram helpers — implementations live in @/lib/notify (shared module).
// Imported for local use AND re-exported for backward compatibility with
// sop-authoring.ts (which does `import { notifyTelegram } from sop-auto-replace`).
// ---------------------------------------------------------------------------

import {
  resolveOwnerChatId as findClientChatId,
  notifyTelegram,
} from '@/lib/notify';

export { findClientChatId, notifyTelegram };

export interface EnqueueAutoReplaceOptions {
  /** Override impacted-task count (the DELETE handler usually already has it). */
  impactedTasks?: number;
  /** Disable Telegram during smoke tests. */
  notify?: boolean;
}

export async function enqueueAutoReplace(
  deletedSopId: string,
  opts: EnqueueAutoReplaceOptions = {}
): Promise<AutoReplaceResult> {
  const deletedSop = queryOne<SOP>(
    'SELECT * FROM sops WHERE id = ? OR slug = ?',
    [deletedSopId, deletedSopId]
  );
  if (!deletedSop) throw new Error(`SOP not found: ${deletedSopId}`);

  const impactedTasks = opts.impactedTasks ?? countImpactedTasks(deletedSop.id);
  const recentAttempts = getRecentAttemptCount(deletedSop);
  const proposalId = uuidv4();
  const now = new Date().toISOString();

  // ----- Recursive safety cap -----
  if (recentAttempts >= 3) {
    const evidence = `Auto-research safety cap hit: ${recentAttempts} prior attempts on "${deletedSop.name}" (${deletedSop.department}) in the last 7 days. Manual authoring required.`;
    run(
      `INSERT INTO sop_proposals
         (id, proposed_name, proposed_department, draft_steps, based_on_task_ids,
          evidence_summary, status, created_at, replaces_sop_id, confidence,
          auto_research_attempts, research_sources)
       VALUES (?, ?, ?, ?, ?, ?, 'escalated', ?, ?, NULL, ?, NULL)`,
      [
        proposalId,
        `[ESCALATED] ${deletedSop.name}`,
        deletedSop.department,
        deletedSop.steps,
        JSON.stringify([]),
        evidence,
        now,
        deletedSop.id,
        recentAttempts + 1,
      ]
    );
    let notified = false;
    if (opts.notify !== false) {
      const chatId = findClientChatId();
      if (chatId) {
        notified = notifyTelegram({
          chatId,
          message: `Auto-research escalation: "${deletedSop.name}" has hit the 3-attempt safety cap. ${impactedTasks} tasks are blocked. Manual author required.`,
        });
      }
    }
    return { proposal_id: proposalId, status: 'escalated', attempts: recentAttempts + 1, escalated: true, notified };
  }

  // ----- Research + synthesis -----
  const { soul, user } = readSoulAndUser();
  const query = buildResearchQueryForSOP(deletedSop);
  const research = await researchForSop(query, { maxResults: 5 });
  const synthesisPrompt = buildSynthesisPrompt({
    deletedSop,
    soul,
    user,
    researchResults: research.results,
    researchAnswer: research.answer,
    noV1: false,
  });
  // QC-07: temperature 0 for deterministic, grounded SOP synthesis (belt-and-
  // suspenders — geminiGenerate now also defaults to 0 for SOP synthesis).
  const raw = await geminiGenerate(synthesisPrompt, { response_mime_type: 'application/json', temperature: 0 });
  const drafted = parseDraftedSOP(raw);

  // QC-07: grounding verdict against the research corpus. This path is
  // review-gated (writes 'auto-generated-pending-review'), so we do NOT block
  // here — but we surface the verdict so the operator sees whether the draft is
  // actually anchored to the sources before approving.
  const grounding = groundDraftedSOP(drafted, research.results, {
    researchUnavailable: research.provider === null,
  });

  const sources = research.results.slice(0, 5).map((r) => ({ title: r.title, url: r.url }));
  const evidenceSummary = [
    `Auto-researched replacement for deleted SOP "${deletedSop.name}".`,
    `Research query: ${query} (provider: ${research.provider ?? 'none'})`,
    research.answer ? `Synthesis hint: ${research.answer}` : '',
    `Grounding: ${grounding.reason}`,
    grounding.ungroundedSteps.length > 0
      ? `Ungrounded steps (verify against sources): ${grounding.ungroundedSteps.join('; ')}`
      : '',
    `Top sources:`,
    ...sources.map((s, i) => `  [${i + 1}] ${s.title} (${s.url})`),
    ``,
    `Operator: review the diff vs v1, verify the sources, then approve to atomically swap.`,
  ]
    .filter(Boolean)
    .join('\n');

  // CC-fixture-002 — the `evidenceSummary` and `research_sources` above come
  // from researchForSop() + geminiGenerate(). If a TAVILY_/GEMINI_FIXTURE_JSON_PATH
  // is active in the live server process, those "sources" are canned and this
  // proposal would be filed as `auto-generated-pending-review` — the operator's
  // approval then promotes it into the canonical `sops` table. Refuse at the
  // write, so a fabricated proposal never exists to be approved.
  assertNoFixtureDerivedServerWrite('a sop_proposals row');

  run(
    `INSERT INTO sop_proposals
       (id, proposed_name, proposed_department, draft_steps, based_on_task_ids,
        evidence_summary, status, created_at, replaces_sop_id, confidence,
        auto_research_attempts, research_sources)
     VALUES (?, ?, ?, ?, ?, ?, 'auto-generated-pending-review', ?, ?, ?, ?, ?)`,
    [
      proposalId,
      drafted.name,
      drafted.department || deletedSop.department,
      JSON.stringify(drafted.steps),
      JSON.stringify([]),
      evidenceSummary,
      now,
      deletedSop.id,
      drafted.confidence ?? null,
      recentAttempts + 1,
      JSON.stringify(sources),
    ]
  );

  let notified = false;
  if (opts.notify !== false) {
    const chatId = findClientChatId();
    if (chatId) {
      const message = [
        `Quick heads-up:`,
        ``,
        `You deleted the SOP "${deletedSop.name}". ${impactedTasks} tasks reference it and are now blocked.`,
        ``,
        `I researched current best practices and drafted a replacement.`,
        `Confidence: ${drafted.confidence ?? 'unscored'}`,
        `Top sources:`,
        ...sources.slice(0, 3).map((s) => `  • ${s.url}`),
        ``,
        `Review: /sops/proposals/${proposalId}`,
        `One click approve unblocks the ${impactedTasks} tasks.`,
      ].join('\n');
      notified = notifyTelegram({ chatId, message });
    }
  }

  return {
    proposal_id: proposalId,
    status: 'auto-generated-pending-review',
    attempts: recentAttempts + 1,
    escalated: false,
    notified,
  };
}

// ----------------------------------------------------------------------
// Approval — atomically inserts v2 SOP and re-points impacted tasks.
// ----------------------------------------------------------------------

export interface ApproveAutoResearchInput {
  proposalId: string;
  reviewer?: string | null;
  edits?: {
    name?: string;
    description?: string;
    department?: string;
    task_keywords?: string;
    steps?: SOPStep[];
    success_criteria?: string;
  };
}

export interface ApproveAutoResearchResult {
  sop_id: string;
  proposal_id: string;
  retargeted_tasks: number;
}

export function approveAutoResearchProposal(input: ApproveAutoResearchInput): ApproveAutoResearchResult {
  const proposal = queryOne<AutoReplaceProposalRow>(
    'SELECT * FROM sop_proposals WHERE id = ?',
    [input.proposalId]
  );
  if (!proposal) throw new Error('proposal not found');
  if (proposal.status !== 'auto-generated-pending-review') {
    throw new Error(`proposal status is ${proposal.status}, expected auto-generated-pending-review`);
  }

  const sopId = uuidv4();
  const now = new Date().toISOString();

  const finalName = input.edits?.name?.trim() || proposal.proposed_name;
  const finalDept = input.edits?.department ?? proposal.proposed_department;
  const finalSteps = input.edits?.steps ? JSON.stringify(input.edits.steps) : proposal.draft_steps;
  const finalDescription = input.edits?.description ?? proposal.evidence_summary;
  const finalKeywords = input.edits?.task_keywords ?? null;
  const finalSuccess = input.edits?.success_criteria ?? null;

  const baseSlug =
    finalName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 60) || `auto-${sopId.slice(0, 8)}`;
  const collision = queryOne<{ id: string }>('SELECT id FROM sops WHERE slug = ?', [baseSlug]);
  const finalSlug = collision ? `${baseSlug}-${sopId.slice(0, 6)}` : baseSlug;

  const v1 = proposal.replaces_sop_id
    ? queryOne<SOP>('SELECT * FROM sops WHERE id = ?', [proposal.replaces_sop_id])
    : null;
  const newVersion = (v1?.version ?? 1) + 1;

  const result = transaction(() => {
    // WS6: one helper resolves the four department columns.
    const dept = sopDepartmentFields(finalDept ?? null);
    run(
      `INSERT INTO sops
         (id, name, slug, description, version, department, task_keywords,
          steps, success_criteria, persona_hints, created_at, updated_at,
          department_original, specialty, home_department)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?)`,
      [
        sopId,
        finalName,
        finalSlug,
        finalDescription,
        newVersion,
        dept.department,
        finalKeywords,
        finalSteps,
        finalSuccess,
        now,
        now,
        dept.department_original,
        dept.specialty,
        dept.home_department,
      ]
    );

    let retargeted = 0;
    if (proposal.replaces_sop_id) {
      const upd = run('UPDATE tasks SET sop_id = ? WHERE sop_id = ?', [sopId, proposal.replaces_sop_id]);
      retargeted = upd.changes;
    }

    run(
      `UPDATE sop_proposals
         SET status = 'approved', reviewed_at = ?, reviewed_by = ?, approved_sop_id = ?
       WHERE id = ?`,
      [now, input.reviewer ?? null, sopId, input.proposalId]
    );

    return { retargeted };
  });

  return {
    sop_id: sopId,
    proposal_id: input.proposalId,
    retargeted_tasks: result.retargeted,
  };
}

/**
 * Side-by-side diff helper used by `/sops/proposals/[id]` page.
 */
export function loadProposalWithV1(
  proposalId: string
): { proposal: AutoReplaceProposalRow; v1: SOP | null; impacted_tasks: number } | null {
  const proposal = queryOne<AutoReplaceProposalRow>(
    'SELECT * FROM sop_proposals WHERE id = ?',
    [proposalId]
  );
  if (!proposal) return null;
  const v1 = proposal.replaces_sop_id
    ? queryOne<SOP>('SELECT * FROM sops WHERE id = ?', [proposal.replaces_sop_id]) || null
    : null;
  const impactedTasks = proposal.replaces_sop_id ? countImpactedTasks(proposal.replaces_sop_id) : 0;
  return { proposal, v1, impacted_tasks: impactedTasks };
}

export function loadAllAutoResearchProposals(
  status: AutoReplaceProposalRow['status'] = 'auto-generated-pending-review'
) {
  const proposals = queryAll<AutoReplaceProposalRow>(
    'SELECT * FROM sop_proposals WHERE status = ? ORDER BY created_at DESC',
    [status]
  );
  return proposals.map((p) => {
    const v1 = p.replaces_sop_id
      ? queryOne<SOP>('SELECT * FROM sops WHERE id = ?', [p.replaces_sop_id]) || null
      : null;
    return { proposal: p, v1 };
  });
}

export { countImpactedTasks };
