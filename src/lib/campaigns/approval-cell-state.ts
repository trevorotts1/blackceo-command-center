/**
 * PBB-128 / T-32 — calendar cell resolution (the browser-safe half).
 *
 * WHAT THIS IS
 * ------------
 * `CampaignApprovalBoard.tsx` is a CLIENT component, so every module it
 * imports at runtime is shipped to the browser. `approval-contract.ts` is the
 * pure read-model, but it hashes with `node:crypto` and parses event time, so
 * it must never be a *runtime* edge of the client graph.
 *
 * This module is the one runtime edge the client is allowed: it resolves a
 * placement to its calendar cell and re-exports the render types. The types are
 * `import type` / `export type` only, so they are erased before bundling — the
 * client graph therefore reaches NO server code at all.
 *
 * PURE. No node builtins, no `@/lib/db`, no `fs` / `child_process`.
 */
import type {
  CampaignApprovalView,
  CalendarCellState,
  PlacementView,
  PublicationState,
} from './approval-contract';
import { createElement } from 'react';

export type { CampaignApprovalView, CalendarCellState, PublicationState };

/** E10 (c) — a refusal in the words the client reads, never a reason code. */
export function plainRefusal(code: string | null): string {
  switch (code) {
    case 'revision_conflict':
    case 'placement_state_changed':
      return 'Someone changed this plan while you were looking. Tap Refresh, then approve.';
    case 'manifest_incomplete':
      return 'This plan is missing a date or a channel. Fill that in, then approve.';
    case 'target_not_found':
      return 'This campaign is no longer here. Go back and open it again.';
    case 'tenant_mismatch':
    case 'unauthenticated':
      return 'This is not your campaign, so nothing was changed.';
    case 'terminal_placement':
      return 'This post is already finished or cancelled, so it cannot be changed.';
    default:
      return 'Nothing was changed. Tap Refresh and try again.';
  }
}

/**
 * E10 (c) — the refusal banner the campaign page renders. The reason code
 * never reaches the browser; only plain words do.
 */
export function RefusalNotice(p: { code: string | null; reason?: string }) {
  return createElement(
    'div',
    { role: 'status', 'data-testid': 'campaign-refusal' },
    plainRefusal(p.code),
  );
}

/** The calendar cell a placement lands in. Publication only with a receipt. */
export function cellStateOf(placement: PlacementView): CalendarCellState {
  // A dated provider completion receipt is the strongest evidence there is;
  // freshness still rides the row for the operator to see.
  if (placement.publication_state === 'CURRENT') return 'published';
  if (placement.freshness === 'stale') return 'stale';
  if (placement.freshness === 'unknown') return 'unknown';
  if (placement.approval_state === 'HELD') return 'held';
  if (placement.approval_state === 'APPROVED') return 'scheduled';
  if (placement.approval_state === 'UNKNOWN') return 'unknown';
  return 'unapproved';
}
