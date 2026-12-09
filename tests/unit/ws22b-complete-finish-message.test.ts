/**
 * ws22b-complete-finish-message.test.ts — DEC8 WS22-b (status row K2).
 *
 * THE BUG THIS PREVENTS: UX-A made the review screen honest, but the server's
 * completion message (src/app/api/interview/complete/route.ts:87) still said
 * "This usually takes 30 to 45 minutes. We will message you when it is ready."
 * That is a promise a blocked finalization may never keep, and it disagreed
 * with the three lines the client actually sees on the screen.
 *
 * Fails on main: there the response message contains "30 to 45" and does
 * not equal the screen's lines. Passes on the branch: the message IS the
 * screen's INTERVIEW_FINISH_LINES, joined — one source of truth, no copy.
 *
 * Drives the REAL POST handler with a throwaway workspace (same pattern as
 * tests/unit/complete-route-refusal.test.ts): state says the interview is
 * already complete, so the handler answers from the canonical file without
 * pressing any script.
 */

import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { INTERVIEW_FINISH_LINES } from '../../src/lib/interview/browser-recovery';

const OPERATOR_TOKEN = 'ws22b-complete-finish-test-token';
process.env.MC_API_TOKEN = OPERATOR_TOKEN;
process.env.MC_INTERVIEW_SECRET =
  process.env.MC_INTERVIEW_SECRET || 'ws22b-complete-finish-test-secret';
if (process.env.NODE_ENV === 'production') process.env.NODE_ENV = 'test';

/** One throwaway workspace holding a finished interview awaiting review. */
function makeBox(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ws22b-complete-finish-'));
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(
    path.join(workspace, '.workforce-build-state.json'),
    `${JSON.stringify(
      {
        interviewComplete: true,
        interviewQc: { status: 'needs-review', reasons: [] },
      },
      null,
      2,
    )}\n`,
    { encoding: 'utf-8' },
  );
  return workspace;
}

const workspace = makeBox();
process.env.OPENCLAW_WORKSPACE_ROOT = workspace;
process.env.OPENCLAW_WORKSPACE_PATH = workspace;
process.env.OPENCLAW_SKILL23_SCRIPTS = path.join(workspace, 'skill23-scripts');

function post(): NextRequest {
  return new NextRequest('http://localhost/api/interview/complete', {
    method: 'POST',
    headers: { host: 'localhost', authorization: `Bearer ${OPERATOR_TOKEN}` },
  });
}

test('the completion message is the review screen\'s own three lines, never the 30-to-45 promise', async () => {
  const { POST } = await import('../../src/app/api/interview/complete/route');
  const res = await POST(post());
  const body = (await res.json()) as { status?: string; message?: string };

  // The route reports the canonical file's verdict: needs-review still builds.
  assert.equal(body.status, 'needs-review');
  assert.equal(typeof body.message, 'string');

  // Equal to the screen, word for word — one source, no drifting copy.
  assert.equal(body.message, INTERVIEW_FINISH_LINES.join(' '));

  // The exact broken promise UX-3 recorded as never kept.
  assert.doesNotMatch(body.message!, /30 to 45/i);
  assert.doesNotMatch(body.message!, /we will message you/i);
});
