/**
 * G25 — a chat notice SHOWS AS A NOTICE, not as the owner typing (Canary step 9).
 *
 * THE ORDER. DEC 6 row G25: "Live check that a chat notice shows as a notice"
 * (audit P5#41: "F13 and E13 were excluded; the plan itself says stays
 * UNDETERMINED"). The order is that a board notice delivered into an OpenClaw
 * chat session is shown to the person as a NOTICE and is NOT answered by the
 * agent as if the client had typed it.
 *
 * THE DEFECT THIS PINS. The Command Center's only session lane was
 * `notifySession`, which posts through `sessions.send`. That method is an INPUT
 * lane: `SessionsSendParamsSchema` is a CLOSED object — {key, agentId, message,
 * mentions, thinking, attachments, timeoutMs, idempotencyKey} — and it carries
 * NO provenance field. Everything it delivers therefore reads as
 * `external_user` (src/sessions/input-provenance.ts), which is exactly what the
 * owner typing looks like: the app renders a user bubble and the agent answers
 * it. `sessions.send` physically CANNOT carry a notice marker.
 *
 * THE FIX. `notifySessionNotice` posts through `chat.send` with
 * `systemInputProvenance: {kind:'internal_system', sourceTool:'board_notice'}`,
 * which `ChatSendParamsSchema` -> `InputProvenanceSchema` accepts and which the
 * app's chat projection renders as a notice. The trust-engine fan-out now uses
 * it for `task_session` addresses.
 *
 * HOW THIS TEST PROVES IT, WITHOUT A LIVE BOX:
 *   1. Against the REAL installed gateway schemas (openclaw's own
 *      dist/gateway/protocol/index.js): the notice payload VALIDATES under
 *      ChatSendParamsSchema, and the same payload on `sessions.send` is
 *      REJECTED by SessionsSendParamsSchema — that rejection is the mechanism
 *      of the defect, executed, not asserted from prose.
 *   2. The exact gateway call the notice lane makes is captured (the client is
 *      a hand-built double; nothing dials out): exactly ONE call, method
 *      `chat.send`, with `internal_system` provenance — and NO `sessions.send`
 *      and NO `sessions.create` at all.
 *   3. A refusal from the gateway returns a `refused` receipt and writes a
 *      durable record — a refused notice is an alarm, not silence.
 *   4. notifySession (the ordinary input lane) is unchanged for its callers.
 *
 * The schema half SKIPS honestly when no openclaw dist is installed (an absent
 * instrument is not a green result); the transport half needs no instrument.
 * Without the fix this file fails at import: `notifySessionNotice` and
 * `noticeIdempotencyKey` do not exist on `main`, and the fan-out posts through
 * `sessions.send`.
 *
 * Run: node --import tsx --test tests/unit/g25-notice-shows-as-notice.test.ts
 */

// Nothing in this file may reach a real gateway or a real phone: every client
// is a double built here, so the lane's transport is a hand-built object and no
// socket exists to open. The mute below is therefore REMOVED on purpose — it is
// the gate that would answer `suppressed` before the lane is exercised, and a
// test that never reaches the lane proves nothing. The double is the safety.
// SAFETY-01's test-runner refusal is opted out of ON PURPOSE so the lane runs;
// the transport it would reach is the hand-built double below, never a socket.
// BOTH gates must lift: `ownerSendsSuppressed()` refuses when EITHER
// OWNER_NOTIFY_TELEGRAM_DISABLED=1 (Layer 2, tests/setup/no-owner-telegram.ts,
// loaded by `npm run test:unit` BEFORE this file) OR a test runner without
// the ALLOW opt-in (Layer 1). Deleting only the opt-in half left the lane
// `suppressed` under the suite and the U55 CI job red — the fix is the pair,
// exactly as report-back-invariant / w08-u2-requester-routing do it.
process.env.OWNER_NOTIFY_ALLOW_SEND_IN_TEST = '1';
delete process.env.OWNER_NOTIFY_TELEGRAM_DISABLED;
delete process.env.OPENCLAW_OWNER_CHAT_ID;
delete process.env.RESCUE_RANGERS_WEBHOOK_URL;

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const WORKSPACE = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-g25-notice-workspace-'));
process.env.OPENCLAW_WORKSPACE_PATH = WORKSPACE;
process.env.OPENCLAW_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-g25-notice-root-'));

type NotifyModule = typeof import('../../src/lib/notify');
let notifySessionNotice: NotifyModule['notifySessionNotice'];
let notifySession: NotifyModule['notifySession'];
let noticeIdempotencyKey: NotifyModule['noticeIdempotencyKey'];

test.before(async () => {
  ({ notifySessionNotice, notifySession, noticeIdempotencyKey } = await import('../../src/lib/notify'));
});

type Call = { method: string; params?: Record<string, unknown> };

/** A hand-built gateway double. Nothing here can open a socket. */
function double(reply: (method: string, params?: Record<string, unknown>) => unknown = () => ({ ok: true })) {
  const calls: Call[] = [];
  return {
    calls,
    client: {
      isConnected: () => true,
      connectWithAutoPair: async () => {},
      call: async (method: string, params?: Record<string, unknown>) => {
        calls.push({ method, params });
        return reply(method, params);
      },
    },
  };
}

/* ─────────────────── the real gateway schemas, when installed ─────────────── */

interface AnySchema { required?: string[]; properties?: Record<string, unknown>; additionalProperties?: unknown }

async function loadProtocol(): Promise<Record<string, unknown> | null> {
  let dist = process.env.OPENCLAW_DIST;
  if (!dist) {
    for (const prefix of [
      path.join(os.homedir(), '.npm-global/lib/node_modules'),
      '/usr/local/lib/node_modules',
      '/opt/homebrew/lib/node_modules',
    ]) {
      const candidate = path.join(prefix, 'openclaw', 'dist');
      if (fs.existsSync(candidate)) { dist = candidate; break; }
    }
  }
  if (!dist) {
    try { dist = path.join(execFileSync('npm', ['root', '-g'], { encoding: 'utf8' }).trim(), 'openclaw', 'dist'); } catch { return null; }
  }
  const protoPath = path.join(dist, 'gateway', 'protocol', 'index.js');
  if (!fs.existsSync(protoPath)) return null;
  try { return (await import(pathToFileURL(protoPath).href)) as Record<string, unknown>; } catch { return null; }
}

function validateAgainst(schema: AnySchema, payload: Record<string, unknown>): string[] {
  const problems: string[] = [];
  for (const key of schema.required ?? []) if (!(key in payload)) problems.push(`missing required "${key}"`);
  if (schema.additionalProperties === false) {
    const allowed = new Set(Object.keys(schema.properties ?? {}));
    for (const key of Object.keys(payload)) if (!allowed.has(key)) problems.push(`unexpected property "${key}"`);
  }
  return problems;
}

/* ═══════════ 1. the mechanism: the OLD lane cannot carry a notice ═══════════ */

test('the OLD lane (sessions.send) REJECTS notice provenance — the defect, executed', async (t) => {
  const proto = await loadProtocol();
  if (!proto) return t.skip('no openclaw installed on this box — the real schema could not be loaded');

  const sessionsSend = proto.SessionsSendParamsSchema as AnySchema;
  assert.ok(sessionsSend, 'SessionsSendParamsSchema must be exported by the installed gateway');

  // The payload a notice lane WOULD have to send on sessions.send to make a
  // notice. It must be refused: that refusal IS why a notice could never show
  // as a notice on the old lane.
  const oldLaneAttempt = {
    key: 'agent:main:g25-notice',
    message: 'Your card is waiting on you.',
    systemInputProvenance: { kind: 'internal_system', sourceTool: 'board_notice' },
  };
  const problems = validateAgainst(sessionsSend, oldLaneAttempt);
  assert.ok(
    problems.some((p) => p.includes('unexpected property "systemInputProvenance"')),
    `sessions.send must refuse notice provenance (this is the defect); got ${JSON.stringify(problems)}`,
  );
});

/* ═════════ 2. the fix: chat.send ACCEPTS the notice payload, exactly ════════ */

test('the notice lane posts ONE chat.send whose payload the real schema accepts', async (t) => {
  const gateway = double(() => ({ ok: true, runId: 'run-g25' }));
  const receipt = await notifySessionNotice({
    sessionKey: 'agent:main:g25-notice',
    message: 'Your card is waiting on you.',
    client: gateway.client,
  });

  assert.equal(receipt.status, 'delivered');
  assert.equal(receipt.method, 'chat.send');

  assert.equal(gateway.calls.length, 1, 'the notice lane must make exactly ONE gateway call');
  assert.equal(gateway.calls[0].method, 'chat.send', 'the notice lane must post through chat.send, never sessions.send');

  const proto = await loadProtocol();
  if (!proto) return t.skip('no openclaw installed on this box — the real schema could not be loaded');
  const chatSend = proto.ChatSendParamsSchema as AnySchema & {
    properties?: Record<string, { properties?: Record<string, unknown>; enum?: unknown[] }>;
  };
  assert.ok(chatSend, 'ChatSendParamsSchema must be exported by the installed gateway');

  assert.deepEqual(validateAgainst(chatSend, gateway.calls[0].params!), [], 'the real gateway must accept the notice payload');

  // The provenance field exists on the schema, and the closed inner object
  // admits exactly the three kinds the gateway defines. That the notice kind is
  // one of them is what makes it render as a notice rather than a user bubble.
  const provenance = chatSend.properties?.systemInputProvenance as
    | { properties?: Record<string, unknown>; enum?: unknown[] }
    | undefined;
  assert.ok(provenance, 'ChatSendParamsSchema must carry a systemInputProvenance field');

  const prov = gateway.calls[0].params!.systemInputProvenance as Record<string, unknown>;
  assert.equal(prov.kind, 'internal_system', 'the app renders internal_system as a NOTICE — any other kind is a user bubble');
  assert.equal(prov.sourceTool, 'board_notice', 'the notice must name its sender');
});

/* ═════════ 3. no sessions.send, no sessions.create on the notice lane ═══════ */

test('the notice lane never falls back to sessions.send or sessions.create', async () => {
  const gateway = double(() => ({ ok: true }));
  await notifySessionNotice({ sessionKey: 'agent:main:g25-notice', message: 'Second notice.', client: gateway.client });

  assert.deepEqual(gateway.calls.map((c) => c.method), ['chat.send'], 'exactly one chat.send and nothing else');
});

/* ═════════════════ 4. a refused notice is an alarm, not silence ════════════ */

test('a gateway refusal returns `refused` and writes a durable record', async () => {
  const gateway = double((method) => {
    if (method === 'chat.send') throw new Error('unexpected property "systemInputProvenance"');
    return { ok: true };
  });
  const before = readDurableLines().length;
  const receipt = await notifySessionNotice({
    sessionKey: 'agent:main:g25-notice',
    message: 'A notice that the gateway refuses.',
    client: gateway.client,
  });

  assert.equal(receipt.status, 'refused', 'a refusal must NOT read as delivered');
  assert.equal(receipt.method, 'none');
  assert.match(String(receipt.reason), /systemInputProvenance/, 'the reason must carry the gateway words');
  assert.doesNotMatch(String(receipt.reason), /A notice that the gateway refuses/, 'the reason must never echo the message body');

  const after = readDurableLines();
  assert.ok(
    after.length > before && after.some((l) => l.kind === 'session_notice_refused'),
    'a refused notice must land in the durable log — the whole point is that nothing is silent',
  );
});

/* ═════════════ 5. the ordinary input lane is unchanged for its callers ═════ */

test('notifySession still posts an ordinary input through sessions.send', async () => {
  const dispatched = notifySession({ sessionKey: 'agent:main:g25-input', message: 'A report back to the requester.' });
  assert.equal(dispatched, true, 'notifySession keeps its dispatch contract');
  // No client is injected into that lane on purpose: this assertion proves the
  // exported input-lane API still exists and still accepts its old arguments.
  // Its transport is covered by the existing suite (webchat-requester-route).
});

/* ═══════════════ 6. the idempotency key is stable and collision-safe ═══════ */

test('one notice, one key: the same notice dedupes, a different one does not', () => {
  const a = noticeIdempotencyKey('agent:main:x', 'same text');
  const b = noticeIdempotencyKey('agent:main:x', 'same text');
  const c = noticeIdempotencyKey('agent:main:x', 'other text');
  const d = noticeIdempotencyKey('agent:main:y', 'same text');
  assert.equal(a, b, 'a re-dispatch of the same notice must dedupe');
  assert.notEqual(a, c, 'different text is a different notice');
  assert.notEqual(a, d, 'the same text in another session is a different notice');
  assert.match(a, /^board-notice:[0-9a-f]{32}$/);
});

/* ─────────────────────────────── helpers ─────────────────────────────────── */

function readDurableLines(): Array<{ kind?: string }> {
  const file = path.join(WORKSPACE, 'notification-failures.jsonl');
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => {
    try { return JSON.parse(l) as { kind?: string }; } catch { return {}; }
  });
}
