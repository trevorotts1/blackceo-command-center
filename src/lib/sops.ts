/**
 * Hybrid SOP system helpers.
 *
 * Trevor confirmed (2026-05-24): `task.sop_id` (UUID) → row in `sops` table
 * with structured JSON steps. SOPs are the second leg of the Triad Rule
 * (Task + SOP + Persona) that gates non-backlog status transitions.
 */

import { queryAll, queryOne } from '@/lib/db';
import type { Task } from '@/lib/types';
import { canonicalDeptSlug } from '@/lib/routing/canonical-slug';
import { isEmbeddingAvailable, rankSOPsBySemantic } from '@/lib/sop-embeddings';
import { isKnownPersonaId } from '@/lib/persona-library';
import { sopSpecialtyOf } from '@/lib/sop-departments';

/**
 * FIX-16 (Error 11 / Rule R11) — owning-department SOP firewall.
 *
 * The matcher used to score a SOP against a task by keyword overlap + canonical
 * department match with NO department floor on keyword-only hits. A deck task
 * titled "New web property launch" therefore scored 0.5 (keyword cap) on a
 * "Web Development: New Web Property or Major Feature Launch" SOP and a
 * Customer Support SOP could win on a department-less row — neither is a
 * presentation SOP (observed Aug 5; ERROR 11). Rule R11: tasks carry their
 * owning department's SOP.
 *
 * The firewall restricts the candidate pool BEFORE scoring: a task whose
 * department resolves to a non-empty canonical slug may ONLY be matched against
 * SOPs of that SAME canonical department. A cross-department SOP — however
 * strong its keyword or semantic overlap — is excluded outright and can never
 * surface (keyword path, semantic path, or `getBestSOPForTask`).
 *
 * Three carve-outs preserve prior behavior:
 *   - `general-task` (the mandatory catch-all) is NOT firewalled — a catch-all
 *     task must be able to match any SOP by design.
 *   - A task with NO department (department and workspace_id both resolve
 *     empty) has no owning department to restrict to — legacy unfiltered
 *     behavior is kept.
 *   - A DEPARTMENT-LESS SOP (department null/'') declares no owning department,
 *     so it is not a *cross-department* SOP and stays eligible as a fallback —
 *     this preserves the Triad Rule floor (a task can still reach a generic
 *     SOP when the owning department has no SOP of its own). Only a SOP that
 *     EXPLICITLY declares a different department is excluded.
 *
 * A firewalled department with no SOP in the owning set resolves to `null` in
 * `getBestSOPForTask`, and the dispatch-time fast loop already writes the
 * `sop_library_gap` event and proceeds SOP-less (human review) — the intended
 * "presentation SOP or null (held with sop_library_gap)" contract.
 */
const SOP_FIREWALL_CATCH_ALL = 'general-task';

/**
 * ISSUE-12 (CC half) - the sibling-department carve-out.
 *
 * THE DEFECT: `podcast` and `audio` are two separate canonical departments
 * (canonical-slug.ts CANONICAL_SLUGS), with no alias between them. The firewall
 * above admits only SOPs whose department canonicalizes to the task's, so a
 * podcast task on a box that was seeded with audio SOPs but no podcast SOPs has
 * an EMPTY candidate pool. `getBestSOPForTask` returns null, the dispatcher
 * writes `sop_library_gap`, and the card bounces to the human with
 * "Missing: SOP" forever. Nothing on the box can clear it.
 *
 * WHY NOT AN ALIAS: mapping `podcast` to `audio` in canonical-slug.ts would
 * collapse the podcast workspace that migrations 113 and 122 seed, taking its
 * Kanban lane with it. The two departments must stay distinct; only the SOP
 * LOOKUP widens, and only when it would otherwise find nothing.
 *
 * SCOPE: the widening is deliberately narrow. It applies ONLY when the owning
 * pool is completely empty, ONLY to the departments listed here, and it is
 * symmetric so an audio task on a podcast-only box is repaired the same way.
 * An unrelated department is never widened: a marketing task with no marketing
 * SOP still resolves to null and still bounces, which is the correct answer
 * when no sibling craft exists.
 */
export const SOP_SIBLING_DEPARTMENTS: Record<string, string[]> = {
  podcast: ['audio'],
  audio: ['podcast'],
};

/** The marker reason recorded on every SOP admitted by the widening above. */
export const SOP_SIBLING_FALLBACK_REASON = 'sibling-department-fallback';

export interface EligibleSopPool<T extends SOP> {
  /** The SOPs that may be scored for this task. */
  eligible: T[];
  /** True when the owning-department pool was empty and siblings were admitted. */
  widened: boolean;
  /** The task's canonical owning department ('' when it has none). */
  owningDepartment: string;
  /** The sibling departments admitted by the widening (empty when not widened). */
  siblingDepartments: string[];
}

/**
 * Resolve the SOP pool a task may be scored against, applying the FIX-16
 * owning-department firewall first and the ISSUE-12 sibling widening only if
 * that leaves nothing at all.
 */
export function resolveEligibleSops<T extends SOP>(
  sops: T[],
  task: Pick<Task, 'title' | 'description'> & {
    department?: string | null;
    workspace_id?: string | null;
  },
): EligibleSopPool<T> {
  const taskDeptCanon = canonicalDeptSlug(task.department ?? task.workspace_id ?? '');
  if (!taskDeptCanon || taskDeptCanon === SOP_FIREWALL_CATCH_ALL) {
    return { eligible: sops, widened: false, owningDepartment: taskDeptCanon, siblingDepartments: [] };
  }
  const owning = sops.filter((sop) => {
    const sopDeptCanon = canonicalDeptSlug(sopSpecialty(sop));
    // Department-less SOP: not a cross-dept SOP — keep it as the fallback floor.
    if (!sopDeptCanon) return true;
    // Explicitly-declared department: must equal the task's owning department.
    return sopDeptCanon === taskDeptCanon;
  });
  if (owning.length > 0) {
    return { eligible: owning, widened: false, owningDepartment: taskDeptCanon, siblingDepartments: [] };
  }

  const siblings = SOP_SIBLING_DEPARTMENTS[taskDeptCanon] ?? [];
  if (siblings.length === 0) {
    // No sibling craft to fall back on. An empty pool is the correct answer:
    // getBestSOPForTask returns null and the dispatcher's sop_library_gap path
    // holds the card for a human, exactly as before.
    return { eligible: owning, widened: false, owningDepartment: taskDeptCanon, siblingDepartments: [] };
  }
  const widenedPool = sops.filter((sop) => siblings.includes(canonicalDeptSlug(sopSpecialty(sop))));
  if (widenedPool.length === 0) {
    return { eligible: owning, widened: false, owningDepartment: taskDeptCanon, siblingDepartments: [] };
  }
  return { eligible: widenedPool, widened: true, owningDepartment: taskDeptCanon, siblingDepartments: siblings };
}

export function filterSopsToOwningDepartment<T extends SOP>(
  sops: T[],
  task: Pick<Task, 'title' | 'description'> & {
    department?: string | null;
    workspace_id?: string | null;
  },
): T[] {
  return resolveEligibleSops(sops, task).eligible;
}

/**
 * F3.9 — a step-level SOP → persona-role SLOT contract.
 *
 * An SOP that spans multiple crafts (e.g. "Build a website": CONTENT / CODE /
 * IMAGE) declares one `persona_slot` per craft step. When >1 slot is declared,
 * `createTaskCore` runs decomposition in `--combined` mode and the matcher fills
 * EACH slot with a distinct best-fit persona (F3.7). Slots are the per-step
 * contract; `SOP.persona_hints` stays the SOP-LEVEL hint list (F3.4).
 *
 * Vocabulary is intentionally the EXISTING taxonomy — no new taxonomy to invent:
 *   - `task_category` = an `infer-task-category` slug (e.g. `content-write`,
 *     `code`, `design`), which pins the craft floor + primary-domain bonus.
 *   - `domains`       = `CRAFT_PRIMARY_DOMAINS` families (e.g. `copywriting`,
 *     `software-craft`, `visual-storytelling`).
 *   - `audience_from` = `'task'` folds the task's audience context into the
 *     slot's Layer-5 query (so a CONTENT slot for "Black women" reaches the
 *     lived-experience persona).
 *   - `required`      = a required slot may NEVER be left empty; it inherits the
 *     FDN-1 fallback guarantee (dept-default persona) on the CC side.
 */
export interface PersonaSlot {
  /** Short slot name, e.g. "content" | "code" | "image". */
  slot: string;
  /** infer-task-category slug forced for this slot's per-sub-task match. */
  task_category?: string;
  /** CRAFT_PRIMARY_DOMAINS families this slot should resolve within. */
  domains?: string[];
  /** 'task' = fold the task's audience context into the slot's Layer-5 query. */
  audience_from?: 'task' | 'none';
  /** A required slot must always resolve to a persona (FDN-1 guarantee). */
  required?: boolean;
}

export interface SOPStep {
  name: string;
  checklist?: string[];
  success_criteria?: string;
  persona_hint?: string;
  /** F3.9 — optional per-step persona-role slot (multi-craft SOPs). */
  persona_slot?: PersonaSlot;
}

export interface SOP {
  id: string;
  name: string;
  slug: string;
  description?: string | null;
  version: number;
  /** The MOVE target: the home department for the eleven shipped values, a
   *  client's own name exactly as written. Migration 188. */
  department?: string | null;
  /** The craft identity: lower-cased with the two shipped aliases applied
   *  (`billing` -> `billing-finance`), or a client's own name verbatim.
   *  Reader code that scores, votes or routes ON the craft reads THIS. */
  specialty?: string | null;
  /** The one-of-eleven home department ('marketing-growth', 'general',
   *  'custom'). Migration 188. */
  home_department?: string | null;
  /** The department spelling exactly as it was first written. Migration 188. */
  department_original?: string | null;
  role?: string | null; // role-folder slug (NULL for department-level SOPs); migration 050
  source?: string | null; // 'role-library' for on-disk imports, NULL otherwise; migration 050
  task_keywords?: string | null;
  steps: string; // JSON-serialized SOPStep[]
  success_criteria?: string | null;
  persona_hints?: string | null; // JSON-serialized string[]
  deleted_at?: string | null;
  created_at: string;
  updated_at: string;
}

/**
 * WS6 — the department a SOP is scored/routed BY.
 *
 * Before migration 188 that was `department`, and it carried the specialty.
 * After the move `department` carries the HOME, so every reader that means the
 * craft reads `specialty`. Rows written before 188 (or by a not-yet-upgraded
 * writer) may have `specialty` NULL — fall back to `department` so an
 * unmigrated row is never silently dropped from its own pool.
 *
 * ONE implementation lives in sop-departments.ts (`sopSpecialtyOf`); this is the
 * SOPS-shaped alias so callers already holding a SOP row need no extra import.
 */
export function sopSpecialty(sop: Pick<SOP, 'specialty' | 'department'>): string {
  return sopSpecialtyOf(sop) ?? '';
}

export interface SOPSuggestion {
  sop: SOP;
  score: number;
  reasons: string[];
}

/**
 * Validate that the `steps` value is a JSON array of SOPStep-shaped objects.
 * Returns the parsed array on success or throws with a clear message.
 */
export function parseAndValidateSteps(stepsRaw: unknown): SOPStep[] {
  let parsed: unknown;
  if (typeof stepsRaw === 'string') {
    try {
      parsed = JSON.parse(stepsRaw);
    } catch (err) {
      throw new Error(`steps must be valid JSON: ${(err as Error).message}`);
    }
  } else {
    parsed = stepsRaw;
  }

  if (!Array.isArray(parsed)) {
    throw new Error('steps must be a JSON array');
  }
  if (parsed.length === 0) {
    throw new Error('steps must contain at least one step');
  }

  const out: SOPStep[] = [];
  parsed.forEach((step, idx) => {
    if (typeof step !== 'object' || step === null) {
      throw new Error(`steps[${idx}] must be an object`);
    }
    const s = step as Record<string, unknown>;
    if (typeof s.name !== 'string' || !s.name.trim()) {
      throw new Error(`steps[${idx}].name is required`);
    }
    const checklist = s.checklist;
    if (checklist !== undefined && checklist !== null) {
      if (!Array.isArray(checklist) || !checklist.every((c) => typeof c === 'string')) {
        throw new Error(`steps[${idx}].checklist must be string[]`);
      }
    }
    if (s.success_criteria !== undefined && s.success_criteria !== null && typeof s.success_criteria !== 'string') {
      throw new Error(`steps[${idx}].success_criteria must be string`);
    }
    if (s.persona_hint !== undefined && s.persona_hint !== null && typeof s.persona_hint !== 'string') {
      throw new Error(`steps[${idx}].persona_hint must be string`);
    }
    // F3.9 — validate + PRESERVE an optional persona_slot so a slot survives a
    // round-trip through any SOP-editing API route (which re-validates steps).
    const personaSlot = validatePersonaSlot(s.persona_slot, idx);
    out.push({
      name: s.name.trim(),
      checklist: Array.isArray(checklist) ? (checklist as string[]) : undefined,
      success_criteria: typeof s.success_criteria === 'string' ? s.success_criteria : undefined,
      persona_hint: typeof s.persona_hint === 'string' ? s.persona_hint : undefined,
      ...(personaSlot ? { persona_slot: personaSlot } : {}),
    });
  });
  return out;
}

/**
 * Validate + normalize an optional step-level persona_slot (F3.9). Returns the
 * cleaned slot or undefined when absent. Throws with a clear message on a
 * malformed slot so a bad SOP author-time payload fails loud, not silent.
 */
export function validatePersonaSlot(raw: unknown, idx = 0): PersonaSlot | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object') {
    throw new Error(`steps[${idx}].persona_slot must be an object`);
  }
  const s = raw as Record<string, unknown>;
  if (typeof s.slot !== 'string' || !s.slot.trim()) {
    throw new Error(`steps[${idx}].persona_slot.slot is required`);
  }
  if (s.task_category !== undefined && s.task_category !== null && typeof s.task_category !== 'string') {
    throw new Error(`steps[${idx}].persona_slot.task_category must be string`);
  }
  if (
    s.domains !== undefined &&
    s.domains !== null &&
    (!Array.isArray(s.domains) || !s.domains.every((d) => typeof d === 'string'))
  ) {
    throw new Error(`steps[${idx}].persona_slot.domains must be string[]`);
  }
  if (
    s.audience_from !== undefined &&
    s.audience_from !== null &&
    s.audience_from !== 'task' &&
    s.audience_from !== 'none'
  ) {
    throw new Error(`steps[${idx}].persona_slot.audience_from must be 'task' | 'none'`);
  }
  return {
    slot: s.slot.trim(),
    task_category: typeof s.task_category === 'string' ? s.task_category.trim() : undefined,
    domains: Array.isArray(s.domains) ? (s.domains as string[]) : undefined,
    audience_from: s.audience_from === 'task' || s.audience_from === 'none' ? s.audience_from : undefined,
    required: s.required === true,
  };
}

/**
 * Extract the ordered list of declared persona slots from a SOP's `steps` JSON.
 * Tolerant: returns [] on malformed/absent steps (never throws) so the CALLER
 * (createTaskCore's single-vs-combined decision) degrades to text decomposition
 * rather than failing task creation.
 */
export function getPersonaSlots(stepsRaw: string | SOPStep[] | null | undefined): PersonaSlot[] {
  if (!stepsRaw) return [];
  let steps: unknown;
  if (typeof stepsRaw === 'string') {
    try {
      steps = JSON.parse(stepsRaw);
    } catch {
      return [];
    }
  } else {
    steps = stepsRaw;
  }
  if (!Array.isArray(steps)) return [];
  const slots: PersonaSlot[] = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i] as Record<string, unknown> | null;
    if (!step || typeof step !== 'object') continue;
    try {
      const slot = validatePersonaSlot(step.persona_slot, i);
      if (slot) slots.push(slot);
    } catch {
      // A single malformed slot is skipped — never fail slot extraction on one bad step.
    }
  }
  return slots;
}

/**
 * Score a SOP against a task. Higher = better match.
 *
 *  - Department exact match (canonical): +0.5
 *  - Role match (sop.role === agentRoleSlug): +0.5 (Tier 2 item 7)
 *  - Each keyword overlap with task title/description: +0.1 (cap 0.5)
 *
 * Range: 0 to ~1.5
 */
export function scoreSOPForTask(
  sop: Pick<SOP, 'department' | 'specialty' | 'task_keywords' | 'role'>,
  task: Pick<Task, 'title' | 'description'> & {
    department?: string | null;
    workspace_id?: string | null;
    /** Optional: the assigned agent's role slug. When supplied, sop.role matching adds +0.5. */
    agentRoleSlug?: string | null;
  },
  /**
   * ISSUE-12: set ONLY by the sibling-department widening, and only when the
   * owning pool was empty. Scoring is otherwise byte-for-byte unchanged.
   */
  opts: { siblingDepartments?: string[] } = {}
): { score: number; reasons: string[] } {
  let score = 0;
  const reasons: string[] = [];

  // Use canonical slug normalization so "dept-marketing", "billing", "ceo-com"
  // etc. all match the canonical SOP department slug.
  const taskDeptRaw = task.department || task.workspace_id || '';
  const taskDeptCanon = canonicalDeptSlug(taskDeptRaw);
  const sopDeptCanon = canonicalDeptSlug(sopSpecialty(sop));
  if (sopDeptCanon && taskDeptCanon && sopDeptCanon === taskDeptCanon) {
    score += 0.5;
    reasons.push(`department match (${sopDeptCanon})`);
  } else if (
    sopDeptCanon &&
    taskDeptCanon &&
    (opts.siblingDepartments ?? []).includes(sopDeptCanon)
  ) {
    // A sibling credit, deliberately BELOW the 0.5 owning-department credit so
    // an owning SOP always outranks a sibling head to head. Without a credit
    // here the widening would be cosmetic: a sibling SOP can earn at most 0.5
    // from keywords, and getBestSOPForTask's 0.5 threshold would reject nearly
    // every one of them, so the card would keep bouncing with "Missing: SOP".
    // With it, one keyword hit is enough to clear the threshold and a sibling
    // SOP with NO textual relevance at all still correctly resolves to null.
    score += 0.4;
    reasons.push(`${SOP_SIBLING_FALLBACK_REASON} (${taskDeptCanon} -> ${sopDeptCanon})`);
  }

  if (sop.task_keywords) {
    const keywords = sop.task_keywords
      .split(',')
      .map((k) => k.trim().toLowerCase())
      .filter(Boolean);
    const haystack = `${task.title || ''} ${task.description || ''}`.toLowerCase();
    const hits = keywords.filter((k) => haystack.includes(k));
    if (hits.length > 0) {
      const kwScore = Math.min(0.5, hits.length * 0.1);
      score += kwScore;
      reasons.push(`keywords: ${hits.join(', ')}`);
    }
  }

  // Tier 2 item 7: role-weighted SOP scoring.
  // When the SOP carries a role slug and it matches the assigned agent's role,
  // boost by +0.5 so specialist how-to wins over generic department SOPs.
  if (sop.role && task.agentRoleSlug) {
    const sopRoleNorm = sop.role.trim().toLowerCase();
    const agentRoleNorm = task.agentRoleSlug.trim().toLowerCase();
    if (sopRoleNorm && agentRoleNorm && (sopRoleNorm === agentRoleNorm || agentRoleNorm.includes(sopRoleNorm) || sopRoleNorm.includes(agentRoleNorm))) {
      score += 0.5;
      reasons.push(`role match (${sop.role})`);
    }
  }

  return { score, reasons };
}

/**
 * Return the top N SOP suggestions for a given task.
 * Excludes soft-deleted SOPs.
 */
/**
 * Return the top N SOP suggestions for a given task — keyword path only.
 *
 * This is the synchronous baseline that is always available. The async
 * `suggestSOPsForTask` extends it with semantic (embedding) ranking when a
 * key is configured. Both share this core implementation so the keyword path
 * is never silently bypassed.
 */
export function suggestSOPsForTaskKeyword(
  task: Pick<Task, 'title' | 'description'> & { department?: string | null; workspace_id?: string | null },
  limit = 3
): SOPSuggestion[] {
  const sops = queryAll<SOP>(
    `SELECT * FROM sops WHERE deleted_at IS NULL`,
    []
  );
  // FIX-16: the owning-department firewall runs BEFORE scoring — a cross-dept
  // SOP is removed from the candidate pool and can never win on keywords.
  // ISSUE-12: and only if that pool is EMPTY, a sibling craft is admitted.
  const pool = resolveEligibleSops(sops, task);
  const eligible = pool.eligible;
  const scoreOpts = pool.widened ? { siblingDepartments: pool.siblingDepartments } : {};
  const scored = eligible
    .map((sop) => {
      const { score, reasons } = scoreSOPForTask(sop, task, scoreOpts);
      return { sop, score, reasons };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored.slice(0, limit);
}

/**
 * Return the top N SOP suggestions for a given task.
 *
 * HYBRID MODE (when OPENAI_API_KEY is configured + embeddings exist):
 *   1. Compute cosine similarity between the task text and all stored SOP
 *      embeddings (brute-force JS, ~5ms over 2,578 rows).
 *   2. Blend with keyword score:
 *        blended = semantic_similarity * 0.7 + keyword_score_normalized * 0.3
 *      This lets a semantically similar SOP with zero keyword overlap still
 *      surface, while an exact-keyword + department match gets a boost.
 *   3. Include any keyword-only hits (score > 0) that the semantic pass
 *      might have ranked too low, so we never regress vs. the old path.
 *
 * FALLBACK (no key or no embeddings in DB):
 *   Identical to the previous pure-keyword path — zero behavior change.
 *
 * The function is async because embedding the query text requires a network
 * call to OpenAI. The fallback is synchronous-equivalent (Promise.resolve).
 */
export async function suggestSOPsForTask(
  task: Pick<Task, 'title' | 'description'> & { department?: string | null; workspace_id?: string | null },
  limit = 3
): Promise<SOPSuggestion[]> {
  // Always compute keyword scores — they're the guaranteed fallback.
  const sops = queryAll<SOP>(`SELECT * FROM sops WHERE deleted_at IS NULL`, []);
  // FIX-16: the owning-department firewall runs BEFORE scoring on BOTH paths
  // (semantic + keyword fallback) so a cross-dept SOP can never surface, even
  // when it is the strongest semantic neighbor.
  // ISSUE-12: and only if that pool is EMPTY, a sibling craft is admitted, on
  // both paths for the same reason.
  const pool = resolveEligibleSops(sops, task);
  const eligible = pool.eligible;
  const scoreOpts = pool.widened ? { siblingDepartments: pool.siblingDepartments } : {};
  const keywordMap = new Map<string, { score: number; reasons: string[] }>();
  for (const sop of eligible) {
    const { score, reasons } = scoreSOPForTask(sop, task, scoreOpts);
    keywordMap.set(sop.id, { score, reasons });
  }

  // Attempt semantic ranking.
  if (isEmbeddingAvailable()) {
    const queryText = `${task.title ?? ''} ${task.description ?? ''}`.trim();
    if (queryText.length > 0) {
      const semanticHits = await rankSOPsBySemantic(queryText);

      if (semanticHits.length > 0) {
        // Build a fast lookup: sopId → semantic rank position (0-based) + similarity
        const semanticMap = new Map<string, number>();
        for (const hit of semanticHits) {
          semanticMap.set(hit.sopId, hit.similarity);
        }

        // Max keyword score for normalization (avoid div-by-zero)
        const maxKw = Math.max(...Array.from(keywordMap.values()).map((v) => v.score), 0.001);

        const blended: SOPSuggestion[] = eligible.map((sop) => {
          const kw = keywordMap.get(sop.id) ?? { score: 0, reasons: [] };
          const sem = semanticMap.get(sop.id) ?? 0;
          // Map cosine similarity [-1,1] → [0,1]; then weight 70% semantic, 30% keyword
          const semNorm = (sem + 1) / 2;
          const kwNorm = kw.score / maxKw;
          const blendedScore = semNorm * 0.7 + kwNorm * 0.3;
          const reasons = [...kw.reasons];
          if (sem > 0.3) {
            reasons.push(`semantic similarity ${sem.toFixed(3)}`);
          }
          return { sop, score: blendedScore, reasons };
        });

        // Include everything with either a meaningful semantic signal or a keyword hit.
        // Threshold: semantic contribution > 0.35 (roughly cosine > 0) OR any keyword match.
        const filtered = blended.filter(
          (s) => s.score > 0.35 || (keywordMap.get(s.sop.id)?.score ?? 0) > 0
        );
        filtered.sort((a, b) => b.score - a.score);
        return filtered.slice(0, limit);
      }
    }
  }

  // Pure keyword fallback — identical to the old synchronous path.
  const kwResults = eligible
    .map((sop) => {
      const { score, reasons } = keywordMap.get(sop.id)
        ? { ...keywordMap.get(sop.id)! }
        : scoreSOPForTask(sop, task, scoreOpts);
      return { sop, score, reasons };
    })
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);
  return kwResults.slice(0, limit);
}

/**
 * Returns the best SOP for a task only if the top match scores above the
 * threshold. Otherwise returns null (operator picks manually).
 */
export async function getBestSOPForTask(
  task: Pick<Task, 'title' | 'description'> & { department?: string | null; workspace_id?: string | null },
  threshold = 0.5
): Promise<SOP | null> {
  const suggestions = await suggestSOPsForTask(task, 1);
  if (suggestions.length === 0) return null;
  if (suggestions[0].score < threshold) return null;
  const best = suggestions[0];
  // ISSUE-12: record WHY a cross-department SOP was allowed to win. Without
  // this line the only visible evidence would be a podcast card carrying an
  // audio SOP, which reads as the firewall having failed rather than as a
  // deliberate, pool-empty fallback.
  if (best.reasons.some((reason) => reason.startsWith(SOP_SIBLING_FALLBACK_REASON))) {
    console.log(
      `[sops] ${SOP_SIBLING_FALLBACK_REASON}: no SOP in the owning department, matched a sibling department instead (sop ${best.sop.slug}, score ${best.score.toFixed(3)})`
    );
  }
  return best.sop;
}

/**
 * Validate a persona_id against the ACTUAL persona library (persona-categories.json).
 *
 * Prior art: this function was sentinel-only — any non-sentinel string passed,
 * including garbage like "blahblahblah". MR-32 closes that gap by routing through
 * isKnownPersonaId, which validates against the loaded persona catalog.
 *
 * Degradation: if persona-categories.json is unavailable (TCC block, missing file,
 * etc.) the gate falls back to sentinel-only so the system stays operational rather
 * than locking every card in Backlog.
 */
export function isValidPersonaId(personaId: string | null | undefined): boolean {
  return isKnownPersonaId(personaId);
}

/**
 * Triad Rule gate. Validates that a task has the three things required to
 * leave backlog: a real description, a non-deleted SOP, and a real persona.
 *
 * Returns the list of missing keys (empty = good to go).
 */
export interface TriadCheckInput {
  description?: string | null;
  sop_id?: string | null;
  persona_id?: string | null;
}

export function checkTriad(task: TriadCheckInput): { missing: string[] } {
  const missing: string[] = [];

  if (!task.description || !task.description.trim()) {
    missing.push('description');
  }

  if (!task.sop_id) {
    missing.push('sop_id');
  } else {
    const sop = queryOne<{ id: string; deleted_at: string | null }>(
      'SELECT id, deleted_at FROM sops WHERE id = ?',
      [task.sop_id]
    );
    if (!sop || sop.deleted_at) {
      missing.push('sop_id');
    }
  }

  if (!isValidPersonaId(task.persona_id)) {
    missing.push('persona_id');
  }

  return { missing };
}

/**
 * KAN-003: liveness probe for an attached SOP id.
 *
 * checkTriad() above already treats a truthy-but-dead sop_id (row missing or
 * soft-deleted, e.g. legacy truncated ids removed by a re-ingest) as missing —
 * this is the same predicate as a boolean so the dispatch-time self-heal
 * (`resolveSopForTask` in task-dispatcher.ts) can tell "attached and live, do
 * nothing" apart from "attached but dead, re-pull the department fit".
 *
 * Fail-OPEN on read error (returns true): a transient DB failure must preserve
 * the old short-circuit, never trigger a re-pull storm.
 */
export function isLiveSopId(sopId: string | null | undefined): boolean {
  if (!sopId) return false;
  try {
    const row = queryOne<{ deleted_at: string | null }>(
      'SELECT deleted_at FROM sops WHERE id = ?',
      [sopId]
    );
    return !!row && !row.deleted_at;
  } catch {
    return true;
  }
}
