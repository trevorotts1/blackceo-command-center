/**
 * guideBase first-open gap — one focused synthetic case.
 *
 * A draft tab mounted before the owner-only guide grant exists sees guideBase ''.
 * When the grant is issued after mount, the late-grant path may update ONLY
 * guideBase for the SAME draft at the SAME revision; unsaved answers stay put and
 * different ids / stale revisions are rejected. Source guards pin the visibility,
 * bounded-check and stop-on-enabled gates around the mounted-tab refresh.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {GUIDE_BASE, guideRefreshPending, withLateGuideBase} from '../src/components/ad-to-text/guide-refresh';

function session(over: any = {}) {
  return {
    commandOrigin: 'https://command.example', installationId: 'inst-1', companyId: 'company-1', locationId: 'loc-1',
    workspaceId: 'workspace-1', companyName: 'Synthetic Co', campaigns: [],
    draft: {id: 'campaign-draft-1', revision: 7, step: 11,
      answers: {offer: 'consult', budget: 'unsaved local edit'}, status: 'draft', prefix: 'P'},
    lines: [], calendars: [], domain: '', guideBase: '', csrf: 'csrf', ...over,
  } as any;
}

test('late guide grant in a mounted draft tab: same draft+revision only, guideBase only, unsaved answers preserved', () => {
  const mounted = session();
  const late = session({guideBase: GUIDE_BASE});

  assert.equal(guideRefreshPending(mounted, true), true);
  assert.equal(guideRefreshPending(mounted, false), false);
  assert.equal(guideRefreshPending(late, true), false);

  const merged = withLateGuideBase(mounted, late, 'campaign-draft-1', 7);
  assert.equal(merged.guideBase, GUIDE_BASE);
  assert.equal(merged.draft.answers.offer, 'consult');
  assert.equal(merged.draft.answers.budget, 'unsaved local edit');
  assert.equal(merged.draft.step, 11);
  assert.notEqual(merged, mounted);

  // Never apply a different draft or a stale revision (state or latest local ref).
  assert.equal(withLateGuideBase(mounted, session({guideBase: GUIDE_BASE, draft: {...mounted.draft, id: 'other-draft'}}), 'campaign-draft-1', 7), mounted);
  assert.equal(withLateGuideBase(mounted, session({guideBase: GUIDE_BASE, draft: {...mounted.draft, revision: 8}}), 'campaign-draft-1', 7), mounted);
  assert.equal(withLateGuideBase(mounted, late, 'other-id', 7), mounted);
  assert.equal(withLateGuideBase(mounted, late, 'campaign-draft-1', 6), mounted);
  // Same guideBase returns the same state object (no pointless re-render).
  assert.equal(withLateGuideBase(mounted, mounted, 'campaign-draft-1', 7), mounted);
});

test('late-grant path is visibility-gated, bounded, stops once enabled, and leaves the ordinary draft poll untouched', () => {
  const ws = readFileSync(new URL('../src/components/ad-to-text/Workspace.tsx', import.meta.url), 'utf8');
  // ordinary poll runs even for a draft with nothing live and for an archived screen; only busy gates it
  assert.match(ws, /if \(busy\) return;/);
  assert.doesNotMatch(ws, /!session\.transfer && !listClaims/);
  // ...and its draft merge still does NOT carry guideBase
  const draftMerge = ws.match(/\? \{ \.\.\.value, liveRevision: next\.liveRevision[^}]*\}/)?.[0];
  assert.ok(draftMerge);
  assert.doesNotMatch(draftMerge, /guideBase/);
  // dedicated mount-time path
  assert.match(ws, /if \(!guideRefreshPending\(session, draftMode\)\) return;/);
  assert.match(ws, /document\.visibilityState !== 'visible'/);
  assert.match(ws, /document\.addEventListener\('visibilitychange', onVisibility\)/);
  assert.match(ws, /checks >= GUIDE_REFRESH_MAX_ATTEMPTS/);
  assert.match(ws, /withLateGuideBase\(value, next, id, draftRef\.current\.revision\)/);
  assert.match(ws, /\}, \[draftMode, id, session\.guideBase\]\);/);
});
