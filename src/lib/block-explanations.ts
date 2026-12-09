/**
 * block-explanations.ts — the words a CLIENT reads when a card stops.
 *
 * ── The defect this closes ───────────────────────────────────────────────────
 * Every dispatcher and sweep block stores a MACHINE string in `block_reason`
 * ('no_specialist_runtime', 'gateway_down', 'scheduler_lease_lost') and an
 * OPERATOR instruction in `block_needs` ("Wire ~/.openclaw/agents/<dept-slug>/
 * to release this department"). Both columns are rendered verbatim on the card
 * face (`BlockedPanel.tsx`) and in the task detail view (`TaskOverviewPanels.tsx`),
 * so a non-technical owner reads a reason code and a developer task, and the
 * detail heading told them to act on something only an operator can do.
 * CONFIRMED IN CODE (every-channel report 2.1, rows A1–A11).
 *
 * ── The shape ────────────────────────────────────────────────────────────────
 * One table, keyed by the machine reason, in the same spirit as
 * `status-explanations.ts`. Each row answers what happened, why it matters,
 * the best next step, one other step, and WHO fixes it — the owner, support,
 * or the system itself. The wording follows E1's plain-message rules
 * (`src/lib/plain-message.ts`): short sentences, no codes, file paths, web
 * requests or commands in any client-visible line.
 *
 * ── What the table deliberately does NOT cover ───────────────────────────────
 * A block whose reason is already a plain sentence (a QC stop, a campaign hold,
 * a "who is this for?" timeout) has no entry: those callers pass human text and
 * the panels keep rendering it unchanged. `explainBlock` returns null and the
 * UI falls back. The operator view keeps the raw code and the stored operator
 * instruction; only the client view is translated.
 *
 * Pure data. No server imports, so the client panels can use it.
 */

export type BlockFixOwner = 'you' | 'support' | 'itself';

export interface BlockExplanation {
  /** What happened, in a client's words. */
  happened: string;
  /** Why it matters and whose side it is on. */
  why: string;
  /** The best next step. Absent when the system fixes it by itself. */
  best?: string;
  /** One or two other steps. */
  others?: string[];
  /** Who fixes it: the client, support, or the system. */
  who: BlockFixOwner;
  /** Stable short code shown at the end of the client message. */
  code: string;
}

/**
 * Exact machine reason → words. Every key here is produced by a
 * `recordDispatchFailure` or `stopCardPermanently` call site in `src/`;
 * `tests/unit/block-explanations.test.ts` scans the source and fails when a
 * call site passes a machine reason this table does not cover.
 */
export const BLOCK_EXPLANATIONS: Record<string, BlockExplanation> = {
  no_specialist_runtime: {
    happened: 'This work is paused. The helper for this job is not running yet.',
    why: 'This is on our side, not yours. None of your work is lost.',
    best: 'Ask support to switch the helper on.',
    others: ['Try the card again in a few minutes.'],
    who: 'support',
    code: 'B-HELPER',
  },
  // WS16 / SPEC Part 3.0: "fixes itself" is TRUE for the recovery window only —
  // the card is automatically released to the queue once the link is healthy
  // (src/lib/jobs/gateway-down-release.ts), twice. A card that fails a third
  // time is HELD by that module and an "our side" notice goes to the operator,
  // so it never sits on a client board claiming a fix that cannot happen — the
  // defect that left 49 cards blocked on the operator Mac (SPEC row 29).
  gateway_down: {
    happened: 'This work could not start. Our link to your assistants was down.',
    why: 'This is on our side. Nothing you did caused it.',
    who: 'itself',
    code: 'B-LINK',
  },
  // E5 / row G16: 'gateway_down' means "fixes itself" ONLY while the dispatcher
  // still has a retry cycle left. Once every cycle is spent the card is stopped
  // for good, and a stop the client can do something about must reach them —
  // exactly once — instead of staying quiet under the 'itself' entry.
  gateway_down_exhausted: {
    happened: 'This work could not start. Our link to your assistants stayed down too long.',
    why: 'This is on our side. None of your work is lost.',
    best: 'Ask support to check the link.',
    others: ['Try the card again in a few minutes.'],
    who: 'support',
    code: 'B-LINK2',
  },
  triad_incomplete: {
    happened: 'This work is paused. It is missing its setup on our side.',
    why: 'This is on our side. Your request is safe.',
    best: 'Ask support to finish the setup.',
    who: 'support',
    code: 'B-SETUP',
  },
  sop_authoring_pending: {
    happened: 'This work is paused while your new team rules are written.',
    why: 'This is on our side. It starts again by itself.',
    who: 'itself',
    code: 'B-RULES',
  },
  sop_authoring_failed: {
    happened: 'This work is paused. Writing your new team rules did not finish.',
    why: 'This is on our side. Your request is safe.',
    best: 'Ask support to finish the rules.',
    who: 'support',
    code: 'B-RULE',
  },
  mc_api_token_unset: {
    happened: 'This work is paused. A pass code this machine needs is missing.',
    why: 'This is on our side. Your work is saved.',
    best: 'Ask support to restore the pass code.',
    who: 'support',
    code: 'B-PASS',
  },
  scheduler_lease_lost: {
    happened: 'This work was interrupted by a timing problem on our side.',
    why: 'This is on our side. It tries again by itself.',
    who: 'itself',
    code: 'B-TIMING',
  },
  podcast_not_activated: {
    happened: 'This work is paused. Your podcast part is not switched on yet.',
    why: 'Your shows and files are safe.',
    best: 'Ask support to switch your podcast on.',
    who: 'support',
    code: 'B-SHOW',
  },
  podcast_skill_not_resolvable: {
    happened: 'This work is paused. The podcast tools are not ready on this machine.',
    why: 'This is on our side. Your shows and files are safe.',
    best: 'Ask support to set up the podcast tools.',
    who: 'support',
    code: 'B-TOOLS',
  },
  deck_run_identity_missing: {
    happened: 'This slide work is paused. It could not find the deck it belongs to.',
    why: 'This is on our side. Nothing was changed in your deck.',
    best: 'Ask support to send the deck through again.',
    who: 'support',
    code: 'B-DECK',
  },
  presentation_operator_bridge_blocked: {
    happened: 'This slide work is paused while our team connects it.',
    why: 'This is on our side. Your deck is safe.',
    best: 'Ask support to finish the connection.',
    who: 'support',
    code: 'B-BRIDGE',
  },
  presentation_operator_bridge_deferred: {
    happened: 'This slide work is waiting a short while on our side.',
    why: 'Nothing you did caused it.',
    who: 'itself',
    code: 'B-WAITD',
  },
  presentation_operator_bridge_retryable: {
    happened: 'This slide work is waiting a short while on our side.',
    why: 'Nothing you did caused it. It tries again by itself.',
    who: 'itself',
    code: 'B-WAITR',
  },
  presentation_operator_contract_missing: {
    happened: 'This slide work is paused. A team agreement it needs is not in place.',
    why: 'This is on our side. Your deck is safe.',
    best: 'Ask support to restore the agreement.',
    who: 'support',
    code: 'B-PACT',
  },
  wip_limit_in_progress: {
    happened: 'This work is waiting. Too many jobs are running at the same time.',
    why: 'This is on our side. It starts when a slot frees up.',
    who: 'itself',
    code: 'B-SLOT',
  },
};

/**
 * Reasons whose tail varies (a model name, a policy kind). Matched by prefix
 * after the last underscore of the stable head; the entry is shared.
 */
export const BLOCK_EXPLANATION_PREFIXES: Record<string, BlockExplanation> = {
  model_sovereignty_: {
    happened: 'This work is paused. No allowed model was picked for it.',
    why: 'Your account decides which models we may use.',
    best: 'Pick a model for this work. Open Settings, then Models.',
    others: ['Ask support to pick one for you.'],
    who: 'you',
    code: 'B-MODEL',
  },
};

/** The row for a machine reason, or null when the reason is already plain text. */
export function explainBlock(reason: string | null | undefined): BlockExplanation | null {
  const key = (reason ?? '').trim();
  if (!key) return null;
  const exact = BLOCK_EXPLANATIONS[key];
  if (exact) return exact;
  for (const [prefix, entry] of Object.entries(BLOCK_EXPLANATION_PREFIXES)) {
    if (key.startsWith(prefix)) return entry;
  }
  return null;
}

/** One short line naming who fixes it, for the card face and detail view. */
export function whoFixesText(who: BlockFixOwner): string {
  if (who === 'you') return 'You fix this one.';
  if (who === 'support') return 'Support fixes this for you.';
  return 'Fixes itself. Nothing for you to do.';
}

const trimStop = (s: string) => s.trim().replace(/[.\s]+$/, '');

/**
 * The four-part message for one entry, in E1's exact shape
 * (`buildPlainMessage`): what happened and why, then a "Best next step:" line
 * (or "Nothing for you to do."), then the code. Checked by E1's checker in
 * `tests/unit/block-explanations.test.ts`, so no entry can regress into jargon.
 */
export function blockMessage(e: BlockExplanation): string {
  const blocks: string[] = [`${e.happened.trim()}\n${e.why.trim()}`];
  if (e.best) {
    const lines = [`Best next step: ${trimStop(e.best)}.`];
    for (const other of (e.others ?? []).slice(0, 2)) lines.push(`Or: ${trimStop(other)}.`);
    blocks.push(lines.join('\n'));
  } else {
    blocks.push('Nothing for you to do.');
  }
  blocks.push(`Code: ${e.code}`);
  return `${blocks.join('\n\n')}\n`;
}
