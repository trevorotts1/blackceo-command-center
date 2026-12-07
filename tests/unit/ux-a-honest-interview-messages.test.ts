/**
 * DEC6 UX-A — one case per message the interview can show.
 *
 * Fails before the change: `accessErrorIsFinished`, `refusalCode`, and the
 * honest welcome/finish lines do not exist, and the finished-client message is
 * the old "your operator can confirm the finished result" line.
 *
 * Covers, in one file:
 *   • every per-cause sign-in message (browser-recovery.ts) stays distinct;
 *   • the finished-interview message is a receipt, not link advice, and
 *     `accessErrorIsFinished` singles it out so the page routes to the dashboard;
 *   • the welcome and finish screens carry exactly three short honest lines
 *     and never the promises UX-3 records as never kept.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  INTERVIEW_SESSION_ERROR_HELP,
  INTERVIEW_SIGN_IN_HELP,
  INTERVIEW_WELCOME_LINES,
  INTERVIEW_FINISH_LINES,
  accessErrorIsFinished,
  refusalCode,
  signInHelpForSessionError,
} from '../../src/lib/interview/browser-recovery';

/** The promises UX-3 says never come true. */
const NEVER_KEPT = /30 to 45 minutes|we will message you when it is ready/i;

test('every per-cause message is its own sentence, and unknown codes fall back', () => {
  const messages = Object.values(INTERVIEW_SESSION_ERROR_HELP);
  assert.equal(new Set(messages).size, messages.length, 'no two causes share a sentence');
  assert.equal(signInHelpForSessionError('session_expired_or_missing'), INTERVIEW_SIGN_IN_HELP);
  assert.match(signInHelpForSessionError('invalid_enrollment'), /fresh private link/);
  assert.match(signInHelpForSessionError('enrollment_session_mismatch'), /different person/);
  assert.match(signInHelpForSessionError('enrollment_unavailable'), /temporarily unavailable/);
  assert.equal(signInHelpForSessionError('no_such_code'), INTERVIEW_SIGN_IN_HELP);
  assert.equal(signInHelpForSessionError(null), INTERVIEW_SIGN_IN_HELP);
});

test('a finished interview is a receipt: sent to the dashboard, never told to re-open the link', () => {
  const finished = signInHelpForSessionError('interview_already_complete');
  assert.match(finished, /already complete/);
  assert.match(finished, /dashboard/);
  // The LINK-10 failure this unit removes: telling a finished client to re-open
  // the link the session route will keep refusing.
  assert.doesNotMatch(finished, /re-open/i);
  // And the page can branch on it without guessing at prose.
  assert.equal(accessErrorIsFinished(finished), true);
  for (const other of [
    INTERVIEW_SIGN_IN_HELP,
    signInHelpForSessionError('invalid_enrollment'),
    signInHelpForSessionError('enrollment_session_mismatch'),
    signInHelpForSessionError('enrollment_unavailable'),
    null,
    undefined,
  ]) {
    assert.equal(accessErrorIsFinished(other), false);
  }
});

test('a refusal body names its own cause; a non-JSON or code-less body is null', async () => {
  assert.equal(await refusalCode(Response.json({ error: 'interview_already_complete' }, { status: 403 })), 'interview_already_complete');
  assert.equal(await refusalCode(Response.json({ detail: 'no code here' }, { status: 403 })), null);
  assert.equal(await refusalCode(new Response('<html>not json</html>', { status: 403 })), null);
  // Cloned, so the caller can still read the original response body.
  const reused = Response.json({ error: 'enrollment_unavailable' }, { status: 503 });
  assert.equal(await refusalCode(reused), 'enrollment_unavailable');
  assert.equal((await reused.json()).error, 'enrollment_unavailable');
});

test('welcome and finish screens carry three short honest lines, never the broken promise', () => {
  for (const lines of [INTERVIEW_WELCOME_LINES, INTERVIEW_FINISH_LINES]) {
    assert.equal(lines.length, 3, 'three short lines');
    for (const line of lines) {
      assert.ok(line.trim().length > 0);
      assert.ok(line.length <= 140, `"${line}" is one short line`);
      assert.doesNotMatch(line, NEVER_KEPT);
    }
  }
  // The welcome no longer promises the dashboard "as soon as you finish".
  assert.ok(INTERVIEW_WELCOME_LINES.every((l) => !/dashboard opens as soon as/i.test(l)));
  // The finish says what pressing the trigger starts and where progress lives.
  assert.ok(INTERVIEW_FINISH_LINES.some((l) => /dashboard/i.test(l)));
  assert.ok(INTERVIEW_FINISH_LINES.some((l) => /progress/i.test(l)));
});
