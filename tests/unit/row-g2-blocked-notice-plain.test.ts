/**
 * ROW-G2 — order G2: "Fifth-grade words every time, recommended action first".
 *
 * The Dec 8 audit found the one live notice (card T-868B3D) failed the
 * plain-words check 7 ways and that the notice code never calls the checker.
 * WS22-f (PR 962) fixed the fan-out path (`composeFanoutMessage` /
 * `fanOutOpenItems`). The DIRECT blocked notice that `planSends` builds —
 * `blockedMessage`, trust-engine.ts:681, sent at `:922` — was left unguarded:
 * its text ends with no action and no `Code:` line, so it fails
 * `checkPlainMessage` structurally and a client reply has nothing to match.
 *
 * On main: the planned blocked notice fails the checker (2 problems: no
 * "Code:" line, no action line) and carries no reply code.
 * On the branch: the same notice passes the checker, ends with the action line
 * and the exact `Code: T-<id>` the reply door matches, and is built through
 * E1's own builder. A needs value that is machine text never reaches the text.
 *
 * Pure planner tests: synthetic rows, no database, no sends.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_DB = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), 'bc-row-g2-')),
  'mission-control.test.db',
);
process.env.DATABASE_PATH = TMP_DB;
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';

type EngineModule = typeof import('../../src/lib/jobs/trust-engine');
type TrustTaskRow = import('../../src/lib/jobs/trust-engine').TrustTaskRow;
type PlainModule = typeof import('../../src/lib/plain-message');

let engine: EngineModule;
let plain: PlainModule;

const DAYTIME = new Date(2026, 6, 11, 15, 0, 0);
const noDeliverable = () => null;

/** The real T-868B3D row (id and block_needs verbatim; title as the live card). */
const REAL_ID = '868b3d00-0000-4000-8000-000000000000';
const REAL_TITLE = 'GU-174 — Re-pin the V4 path gate to post-fix source without weakening it';
const REAL_NEEDS =
  'Owner action required: QC failure is un-reroutable (executor cannot influence: '
  + '/Volumes/mac mini m4/Downloads/GHL updates/wf/lanes/GHL-200-lane/evidence/W44/GU-174/changed-files.txt '
  + 'is empty (0 bytes) — must contain the complete changed-file list with line counts.)';

function mkTask(over: Partial<TrustTaskRow>): TrustTaskRow {
  return {
    id: over.id ?? 'task-x',
    title: over.title ?? 'Sample task',
    status: over.status ?? 'blocked',
    department: over.department ?? 'sales',
    assigned_agent_name: over.assigned_agent_name ?? null,
    created_at: over.created_at ?? new Date().toISOString(),
    requester_channel: 'requester_channel' in over ? (over.requester_channel ?? null) : 'telegram',
    requester_chat_id: 'requester_chat_id' in over ? (over.requester_chat_id ?? null) : '12345',
    requester_session_key:
      'requester_session_key' in over ? (over.requester_session_key ?? null) : null,
    ack_sent_at: over.ack_sent_at ?? null,
    progress_last_sent_at: over.progress_last_sent_at ?? null,
    completion_sent_at: over.completion_sent_at ?? null,
    block_audience: over.block_audience ?? 'OWNER',
    block_needs: over.block_needs ?? null,
    blocked_notice_sent_at: over.blocked_notice_sent_at ?? null,
    phase_progress_sent_at: over.phase_progress_sent_at ?? null,
    last_reported_phase_label: over.last_reported_phase_label ?? null,
  };
}

test.before(async () => {
  engine = await import('../../src/lib/jobs/trust-engine');
  plain = await import('../../src/lib/plain-message');
});

test('[ROW-G2] the direct blocked notice is plain, recommended action first, and carries the reply code', () => {
  const row = mkTask({
    id: REAL_ID,
    title: REAL_TITLE,
    block_needs: REAL_NEEDS,
    blocked_notice_sent_at: null,
  });
  const plans = engine.planSends([row], { now: DAYTIME, deliverableFor: noDeliverable });
  assert.equal(plans.length, 1, 'the blocked notice must be planned');
  const message = plans[0].message;

  const checked = plain.checkPlainMessage(message);
  assert.deepEqual(checked.problems, [], `the client-visible blocked notice must pass the plain check: ${message}`);

  // Recommended action first and the exact reply the door matches.
  assert.match(message, /Best next step:/, 'the notice must give the recommended action');
  const code = `T-${REAL_ID.slice(0, 6).toUpperCase()}`;
  assert.ok(
    message.trimEnd().split('\n').some((l) => l.trim() === `Code: ${code}`),
    `the notice must end with the exact reply code ${code}: ${message}`,
  );

  // The operator instruction is never client text.
  assert.doesNotMatch(message, /QC failure/, 'machine block_needs must not reach the client');
  assert.doesNotMatch(message, /\.txt/, 'a file path must not reach the client');
});

test('[ROW-G2] a plain owner-worded need is still carried through the checker', () => {
  const row = mkTask({ id: 'task-plain', title: 'Brand deck', block_needs: 'the brand palette' });
  const plans = engine.planSends([row], { now: DAYTIME, deliverableFor: noDeliverable });
  assert.equal(plans.length, 1);
  const message = plans[0].message;
  assert.deepEqual(plain.checkPlainMessage(message).problems, [], message);
  assert.match(message, /the brand palette/, 'an owner-worded need stays in the notice');
});

test('[ROW-G2] every message the blocked path plans passes the checker', () => {
  // Distinct chat ids: planSends coalesces more than DIGEST_THRESHOLD sends to
  // ONE chat into a digest, and a digest is not a per-card notice.
  const rows = [
    mkTask({ id: 'a1', title: 'A card', block_needs: null, requester_chat_id: 'chat-1' }),
    mkTask({ id: 'a2', title: 'A card', block_needs: 'the Q3 figure', requester_chat_id: 'chat-2' }),
    mkTask({ id: 'a3', title: 'A card', block_needs: REAL_NEEDS, requester_chat_id: 'chat-3' }),
    mkTask({ id: 'a4', title: 'GU-174 — Re-pin the V4 path gate', block_needs: 'npm run build failed', requester_chat_id: 'chat-4' }),
    // Plain owner words, but long enough that prefixing them would break the
    // 15-word limit: the guard replaces the text, never sends a failing one.
    mkTask({ id: 'a5', title: 'A card', requester_chat_id: 'chat-5',
      block_needs: 'the final price for each of the three packages we discussed' }),
  ];
  const plans = engine.planSends(rows, { now: DAYTIME, deliverableFor: noDeliverable });
  assert.equal(plans.length, rows.length);
  for (const p of plans) {
    assert.deepEqual(plain.checkPlainMessage(p.message).problems, [], p.message);
  }
  // Each notice keeps its own reply code, even the replaced one.
  for (const [i, p] of plans.entries()) {
    const code = `T-${rows[i].id.slice(0, 6).toUpperCase()}`;
    assert.ok(p.message.includes(`Code: ${code}`), `notice ${rows[i].id} must carry ${code}: ${p.message}`);
  }
});
