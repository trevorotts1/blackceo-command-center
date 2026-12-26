import type {Session} from './api';

export const GUIDE_BASE = '/api/ad-to-text/guides';
export const GUIDE_REFRESH_INTERVAL_MS = 30000;
export const GUIDE_REFRESH_MAX_ATTEMPTS = 20;

/** A mounted draft tab without guide access is the only one that may look for a late
 *  owner-only guide grant. Enabled drafts and non-draft sessions never enter this path. */
export function guideRefreshPending(session: Pick<Session, 'guideBase'>, draftMode: boolean): boolean {
  return draftMode && session.guideBase !== GUIDE_BASE;
}

/** Late-grant merge: change ONLY guideBase, and only for the same draft at the same
 *  revision as the mounted state and the latest local draft ref. Anything else is
 *  returned unchanged so a stale or different-draft response can never be applied. */
export function withLateGuideBase(current: Session, next: Session, expectedId: string, latestRevision: number): Session {
  if (next.draft.id !== expectedId || current.draft.id !== next.draft.id) return current;
  if (next.draft.revision !== current.draft.revision || next.draft.revision !== latestRevision) return current;
  if (next.guideBase === current.guideBase) return current;
  return {...current, guideBase: next.guideBase};
}
