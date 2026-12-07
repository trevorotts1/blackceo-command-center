/**
 * Owner morning report — CORE-18's job file; CORE-19 adds the recommendations step.
 *
 * CORE-19 (7D.2, Fable 10): ask the CEO ONCE for at most three recommendations
 * built from the day's facts and `ownerContext` (CORE-13's goal answers, in the
 * owner's words). A recommendation survives only when it names all three of the
 * goal, a department and a first step. Every survivor is saved to the existing
 * `recommendations` table so a "no" (status `dismissed`) is never offered again.
 * On failure, timeout or a gateway-down frame the step returns nothing and the
 * report goes out with the facts alone — a model call never holds the report.
 *
 * Interface CORE-18 provides (CORE-19 builds against it; see RESUME.md):
 *   buildFacts(...): MorningReportFacts      — facts from Command Center records, no model call
 *   runOwnerMorningReport()                  — the 7:30 AM once-a-day send through E3
 * CORE-19 exports (CORE-18's job calls `runMorningRecommendationsStep`):
 *   MorningReportFacts, MorningRecommendation, buildRecommendationsPrompt,
 *   parseRecommendationLines, readDismissedTitles, saveRecommendation,
 *   generateMorningRecommendations, formatRecommendationBlock,
 *   runMorningRecommendationsStep, MAX_RECOMMENDATIONS, DEFAULT_RECOMMENDATION_TIMEOUT_MS
 */
import { randomUUID } from 'crypto';
import { queryAll, run } from '@/lib/db';
import { forwardToAgent, type ChatTransport } from '@/lib/ceo-chat/gateway';

/** What the report is built from. CORE-18 fills it from Command Center records. */
export interface MorningReportFacts {
  /** Tasks finished yesterday: what was done and where the owner finds it. */
  doneYesterday: { department: string; done: string; where: string }[];
  /** Work in progress right now. */
  workingOnNow: string[];
  /** E7's "waiting on you" list — read only, never counted as a reminder. */
  waitingOnOwner: string[];
  /** Our side's stuck count; the report says "we are on it". */
  stuckCount: number;
  /** Yesterday's NEXT lines. */
  ideas: string[];
}

export interface MorningRecommendation {
  /** The owner's goal, in the owner's words. */
  goal: string;
  /** The department that would do it. */
  department: string;
  /** The first concrete step. */
  firstStep: string;
  /** One of the existing `recommendations` categories. */
  category: 'do-more' | 'stop' | 'watch' | 'try';
}

export const MAX_RECOMMENDATIONS = 3;
export const DEFAULT_RECOMMENDATION_TIMEOUT_MS = 20_000;
const CATEGORIES = ['do-more', 'stop', 'watch', 'try'] as const;

/* ---------------------------- prompt + parser (pure) ---------------------------- */

export function buildRecommendationsPrompt(
  facts: MorningReportFacts,
  ownerContext: string | null | undefined,
): string {
  const goals = (ownerContext ?? '').trim().slice(0, 2_000);
  const list = (items: string[]) => (items.length ? items.map((i) => `- ${i}`).join('\n') : '- none');
  const done = facts.doneYesterday.length
    ? facts.doneYesterday.map((d) => `- [${d.department}] ${d.done}`).join('\n')
    : '- none';
  return [
    'Here is what the company did and is doing, and what the owner wants to achieve.',
    `OWNER GOALS: ${goals || '(none given)'}`,
    `DONE YESTERDAY:\n${done}`,
    `WORKING ON NOW:\n${list(facts.workingOnNow)}`,
    `IDEAS FROM YESTERDAY:\n${list(facts.ideas)}`,
    '',
    `Give at most ${MAX_RECOMMENDATIONS} recommendations that move the owner toward those goals.`,
    'One per line, exactly this shape, and nothing else:',
    "1. goal: <the goal, in the owner's words> | department: <department> | first step: <one concrete first step>",
    'A recommendation that cannot name the goal, the department and the first step must not be written.',
  ].join('\n');
}

const LINE = /^\s*\d+[.)]\s*goal:\s*(.+?)\s*\|\s*department:\s*(.+?)\s*\|\s*first step:\s*(.+?)\s*$/i;

/** Keep only complete lines (goal + department + first step), at most three. */
export function parseRecommendationLines(text: string): MorningRecommendation[] {
  const out: MorningRecommendation[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = LINE.exec(line);
    if (!m) continue;
    const rec: MorningRecommendation = {
      goal: m[1].trim(),
      department: m[2].trim(),
      firstStep: m[3].trim(),
      category: 'try',
    };
    if (!rec.goal || !rec.department || !rec.firstStep) continue;
    out.push(rec);
    if (out.length >= MAX_RECOMMENDATIONS) break;
  }
  return out;
}

/* ------------------------- the existing `recommendations` table ------------------------- */

function normalizeTitle(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Titles the owner said no to. Read only. */
export function readDismissedTitles(): Set<string> {
  const rows = queryAll<{ title: string }>(
    `SELECT title FROM recommendations WHERE status = 'dismissed'`,
  );
  return new Set(rows.map((r) => normalizeTitle(r.title)));
}

/** Save one recommendation so a later "no" can be honored. */
export function saveRecommendation(rec: MorningRecommendation): string {
  const id = randomUUID();
  const category = (CATEGORIES as readonly string[]).includes(rec.category) ? rec.category : 'try';
  run(
    `INSERT INTO recommendations (id, department_id, category, title, description, status)
     VALUES (?, ?, ?, ?, ?, 'pending')`,
    [id, rec.department, category, rec.goal, rec.firstStep],
  );
  return id;
}

/* ------------------------------- the one CEO call ------------------------------- */

/** Collect tokens under a hard deadline. Null on timeout, error or gateway down. */
async function askOnce(
  transport: ChatTransport,
  prompt: string,
  timeoutMs: number,
): Promise<string | null> {
  const stream = transport.forward({
    sessionId: 'owner-morning-report',
    content: prompt,
    metadata: { requester_channel: 'ceo-chat', requester_chat_id: 'owner-morning-report' },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`recommendations timeout after ${timeoutMs}ms`)), timeoutMs);
  });
  let text = '';
  try {
    for (;;) {
      const step = await Promise.race([stream.next(), deadline]);
      if (step.done) return text;
      const chunk = step.value;
      if (chunk.type === 'token') text += chunk.text;
      else if (chunk.type === 'error' || chunk.type === 'gateway_down') return null;
      else if (chunk.type === 'done') return text;
    }
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
    // Close without awaiting: a stand-in stream parked on its own timer must
    // never hold the step (or the report) past the deadline.
    const closing = stream.return?.(undefined) as Promise<unknown> | undefined;
    closing?.catch(() => {
      // Closing must never mask the step's own result.
    });
  }
}

/**
 * Ask the CEO once; return kept, de-duplicated, not-dismissed recommendations
 * (saved unless `persist: false`). Never throws — failure returns [].
 */
export async function generateMorningRecommendations(input: {
  facts: MorningReportFacts;
  ownerContext: string | null | undefined;
  /** Stand-in for tests; defaults to the live on-box gateway. */
  transport?: ChatTransport;
  timeoutMs?: number;
  persist?: boolean;
}): Promise<MorningRecommendation[]> {
  // No goals means no recommendation can name one — skip the model call.
  if (!(input.ownerContext ?? '').trim()) return [];
  const transport: ChatTransport = input.transport ?? {
    probe: async () => ({ up: true }),
    forward: (req) => forwardToAgent(req),
  };
  const text = await askOnce(
    transport,
    buildRecommendationsPrompt(input.facts, input.ownerContext),
    input.timeoutMs ?? DEFAULT_RECOMMENDATION_TIMEOUT_MS,
  );
  if (!text) return [];
  let dismissed = new Set<string>();
  try {
    dismissed = readDismissedTitles();
  } catch {
    // An unreadable table drops nothing; the report still goes out.
  }
  const kept = parseRecommendationLines(text).filter((r) => !dismissed.has(normalizeTitle(r.goal)));
  if (input.persist !== false) {
    for (const rec of kept) {
      try {
        saveRecommendation(rec);
      } catch {
        // A save failure must not withhold the recommendation or the report.
      }
    }
  }
  return kept;
}

/** The numbered block; empty string when there is nothing to show. */
export function formatRecommendationBlock(recs: MorningRecommendation[]): string {
  if (recs.length === 0) return '';
  return [
    'Ideas for you:',
    ...recs.map((r, i) => `${i + 1}. ${r.goal} — ${r.department}: ${r.firstStep}`),
  ].join('\n');
}

/**
 * The step CORE-18's job calls: one CEO call, then ONE send carrying the facts
 * and, when any survived, the numbered block. On failure the body is the
 * facts-only body, unchanged.
 */
export async function runMorningRecommendationsStep(input: {
  facts: MorningReportFacts;
  ownerContext: string | null | undefined;
  /** CORE-18's facts-only body. */
  composeBody: (facts: MorningReportFacts) => string;
  /** CORE-18's E3 send. */
  send: (body: string) => void | Promise<void>;
  transport?: ChatTransport;
  timeoutMs?: number;
  persist?: boolean;
}): Promise<{ sent: boolean; recommendations: MorningRecommendation[] }> {
  const recommendations = await generateMorningRecommendations({
    facts: input.facts,
    ownerContext: input.ownerContext,
    transport: input.transport,
    timeoutMs: input.timeoutMs,
    persist: input.persist,
  });
  const block = formatRecommendationBlock(recommendations);
  const body = block ? `${input.composeBody(input.facts)}\n\n${block}` : input.composeBody(input.facts);
  await input.send(body);
  return { sent: true, recommendations };
}
