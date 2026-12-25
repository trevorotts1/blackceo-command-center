/**
 * Shared owner-notification helpers.
 *
 * notifyTelegram() was previously embedded in sop-auto-replace.ts.  It is
 * extracted here so any module (qc-scorer, tasks PATCH route, etc.) can
 * send Telegram messages without creating a circular dependency on the SOP
 * subsystem.
 *
 * Design contract:
 *   - BEST-EFFORT: a failed send NEVER throws.  The caller gets a boolean so
 *     it can log, but it must not roll back any DB state because of it.
 *   - GATEWAY-ONLY: every send goes through `openclaw message send` (the
 *     OpenClaw gateway). Direct HTTP to api.telegram.org is FORBIDDEN — the
 *     same rule every onboarding-repo script follows.
 *   - Gate: set OWNER_NOTIFY_TELEGRAM_DISABLED=1 to suppress all sends (used
 *     in unit tests and CI environments without openclaw installed).
 *   - SAFETY-01 / TEST-SAFE BY DEFAULT: sends are ALSO refused whenever we are
 *     inside a test runner (node:test / vitest / jest), with NO env var needed.
 *     A test can therefore never reach a real phone even if it forgets the gate
 *     above — see isTestEnvironment(). Opt back in only via the explicit
 *     OWNER_NOTIFY_ALLOW_SEND_IN_TEST=1.
 *   - Chat-ID resolution uses ONLY an explicit owner record, never a guess:
 *       S0  OPENCLAW_OWNER_CHAT_ID in the process env (incl. .env.local)
 *       S0b OPENCLAW_OWNER_CHAT_ID in <cwd>/.env.local
 *       S0c OPENCLAW_OWNER_CHAT_ID in openclaw.json → env.vars
 *       S0d OPENCLAW_OWNER_CHAT_ID in <openclaw root>/secrets/.env
 *       S3  ownerChat in <workspace>/.workforce-build-state.json
 *     No source → nothing is sent to anyone as "the owner". allowFrom ORDER is
 *     NOT an owner record: a household member listed first received a client's
 *     stop-cards (2026-09-28). Every source rejects the known OPERATOR ids.
 *   - OWNER-SENDS HOLD: ownerSendsHold=true in the build state (the onboarding
 *     switch) stops every send to a non-operator chat, at notifyTelegram.
 *   - OPERATOR alerts on a client box go through the operator alert webhook
 *     (FLEET_OPERATOR_ALERT_URL / the fleet-standing gate), never the client's
 *     bot: the operator never opened a chat with it ("chat not found").
 *   - MSG-08 / CC_OPERATOR_IS_OWNER=1 (opt-in, operator's own box ONLY): when
 *     no owner chat resolves (guaranteed on the operator's own board — see
 *     operatorIsOwnerBox() below), notifyOwner() delivers the owner message
 *     directly to the resolved OPERATOR chat id instead of routing it through
 *     the UNDELIVERABLE escalation. Never set on a client box; the guardrail
 *     above is otherwise completely untouched.
 *   - SECRETS: openclaw.json contains a bot token. This module reads the file
 *     to extract allowFrom lists ONLY and never logs or returns any other
 *     field. Never print parsed config contents.
 */

import { execFile } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { resolveBoxIdentity } from '@/lib/box-identity';

/**
 * Owner-send timeout (MSG-01). Bounds the detached child so a truly hung
 * gateway can never pin it forever; the send is fire-and-forget, so this
 * never blocks the request/event loop regardless of its value.
 *
 * FLEET-WIDE BUG (fixed): this was previously 5_000ms. A real
 * `openclaw message send` measured ~6.2s end to end (6.19s / 6.38s, both
 * exit 0), so the old 5s ceiling SIGTERM-killed EVERY owner send about 1.2s
 * before completion — every client Command Center silently failed to notify
 * its owner. Failure signature: "Command failed: openclaw message send" with
 * EMPTY stderr (a timeout kill, not ENOENT). Raised to 30s: comfortably
 * clears the observed ~6.2s send while still bounding a genuinely hung CLI.
 *
 * Overridable via OWNER_SEND_TIMEOUT_MS (ms) for boxes with a slower gateway
 * round-trip, consistent with the other env-tunable knobs in this module
 * (OPENCLAW_OWNER_CHAT_ID, CC_OPERATOR_CHAT_ID, etc). Falls back to the 30s
 * default on anything non-numeric or <= 0.
 */
const DEFAULT_OWNER_SEND_TIMEOUT_MS = 30_000;
function resolveOwnerSendTimeoutMs(): number {
  const raw = process.env.OWNER_SEND_TIMEOUT_MS;
  if (!raw) return DEFAULT_OWNER_SEND_TIMEOUT_MS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_OWNER_SEND_TIMEOUT_MS;
}
const OWNER_SEND_TIMEOUT_MS = resolveOwnerSendTimeoutMs();

/**
 * ── SAFETY-01: A TEST MUST NEVER REACH A HUMAN'S PHONE ───────────────────────
 *
 * `notifyTelegram()` execFile()s the real `openclaw message send`. Its ONLY
 * guard used to be an opt-IN env var (OWNER_NOTIFY_TELEGRAM_DISABLED=1) that
 * each test file had to remember to set at module scope. That is a convention,
 * not a guarantee — and the convention failed: a test fixture drove tasks
 * through the QC scorer (which calls notifyOwner/notifyOwnerDone on promote to
 * done/blocked) WITHOUT setting the var, so every run of the unit suite
 * delivered live Telegram messages to a real person.
 *
 * The defect was never "one file forgot the flag" — it was that a test COULD
 * send at all. The env var is opt-in, so the SAFE state depended on authors
 * remembering it; the failure mode of forgetting was spamming a human.
 *
 * This inverts that: sends are refused whenever we are demonstrably inside a
 * test runner, regardless of any env var. Detection is by runner-injected
 * signals, so it needs no cooperation from test authors and cannot be
 * defeated by a new test file that forgets the convention.
 *
 *   NODE_TEST_CONTEXT  node:test — set to "child-v8"/"child" in EVERY test
 *                      child process. This is the runner this repo's
 *                      `npm run test:unit` actually uses. VERIFIED empirically;
 *                      note NODE_ENV is *undefined* under it, so a NODE_ENV
 *                      check alone would have caught none of the unit suite.
 *   VITEST             vitest (test:vitest / test:component / deep-health).
 *   JEST_WORKER_ID     jest — defensive; not used here today.
 *   NODE_ENV === test  generic convention; last, not first.
 *
 * FAIL-SAFE DIRECTION: a false positive costs one un-sent best-effort
 * notification (the module contract already permits a dropped send). A false
 * negative spams a real human. We bias hard toward refusing.
 *
 * ESCAPE HATCH: OWNER_NOTIFY_ALLOW_SEND_IN_TEST=1 lets a test deliberately
 * exercise the dispatch path (against a stub binary on PATH — see
 * tests/unit/notify-no-send-in-tests.test.ts). It must be set EXPLICITLY, so a
 * real send can only ever happen on purpose, never by omission.
 */
export function isTestEnvironment(): boolean {
  return Boolean(
    process.env.NODE_TEST_CONTEXT ||
      process.env.VITEST ||
      process.env.JEST_WORKER_ID ||
      process.env.NODE_ENV === 'test' ||
      // CI: a build agent has no business DMing a human, and CI runners set this
      // universally (GitHub Actions, GitLab, CircleCI...). Cheap, and it closes
      // any CI harness that invokes a code path outside the runners above.
      process.env.CI,
  );
}

/**
 * True when owner Telegram sends must be suppressed: either the explicit
 * operator/CI mute, or we are inside a test runner without the deliberate
 * opt-in. Single source for both gate sites (notifyTelegram + notifyOwner).
 */
export function ownerSendsSuppressed(): boolean {
  if (process.env.OWNER_NOTIFY_TELEGRAM_DISABLED === '1') return true;
  if (isTestEnvironment() && process.env.OWNER_NOTIFY_ALLOW_SEND_IN_TEST !== '1') {
    return true;
  }
  return false;
}

/**
 * MSG-08 — OPERATOR-OWNER FALLBACK: explicit, config-gated, opt-in ONLY.
 *
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────
 * `resolveOwnerChatId()` correctly rejects every operator id — a client box
 * must never resolve the operator as its owner. But that means on the
 * OPERATOR's OWN board (his `allowFrom` lists only operator ids — there is no
 * client on that box) `resolveOwnerChatId()` is STRUCTURALLY always null, so
 * `notifyOwner()` falls into `escalateUndeliverableOwner()` for EVERY owner
 * report (assigned/started/done) his own tasks generate. SAFETY-04 already
 * de-fanged that into a rate-limited, no-payload digest — but it is still a
 * periodic "UNDELIVERABLE" self-DM about his own board's own activity, which
 * is noise a normal owner report should not have to look like.
 *
 * ── THE FIX IS AN EXPLICIT PER-BOX SIGNAL, NOT A GLOBAL LOOSENING ──────────
 * `validOwnerChatId()` / `resolveOwnerChatId()` are UNCHANGED — the
 * client-spam guardrail (an operator id can never resolve as a client's
 * owner) holds exactly as before, on every box that does not set this flag.
 * This is an opt-in fallback that only ever runs INSIDE `notifyOwner()`,
 * only AFTER `resolveOwnerChatId()` has already returned null, and only ever
 * targets an id that passes the pre-existing `validOperatorChatId()` inverse
 * guard (via `resolveOperatorChatId()`) — so it can never resolve a client id
 * either. A client box is never provisioned with this env var, so its
 * behaviour is identical to before this change.
 *
 * CC_OPERATOR_IS_OWNER=1 — set ONLY on the operator's own board's environment
 * (installer/deploy config), never on a client box. When set, and only when
 * no real owner chat id resolves, `notifyOwner()` delivers the owner-facing
 * message directly to the resolved operator chat id — cleanly, once, with no
 * "UNDELIVERABLE" wrapper — instead of routing it through
 * `escalateUndeliverableOwner()`.
 */
function operatorIsOwnerBox(): boolean {
  if (process.env.CC_OPERATOR_IS_OWNER === '1') return true;
  // ── 2026-07-28 LOOPFIX (durable half of MSG-08) ────────────────────────────
  // The env var alone proved fragile: the flag lived only in the pm2-stored env
  // of one process, so every OTHER node process on the operator box (QC battery
  // scripts, ad-hoc tooling importing this module) silently fell back to the
  // UNDELIVERABLE escalation and DM'd the operator an identical digest per
  // process (observed 7× on 2026-07-27). The marker FILE beside the workspace
  // (`~/.openclaw/.operator-is-owner`) is process-independent: every process
  // that resolves the same live workspace sees the same answer. A client box
  // never has this file (and never sets the env var), so client behaviour is
  // byte-for-byte unchanged. In test runners resolveWorkspaceBase() points at
  // the tmp sandbox, where the marker never exists — tests are unchanged too.
  try {
    return fs.existsSync(
      path.join(path.dirname(resolveWorkspaceBase()), '.operator-is-owner'),
    );
  } catch {
    return false;
  }
}

/**
 * The known OPERATOR chat IDs — never returned as a client owner target.
 *
 * MSG-03 — SINGLE SOURCE: the authoritative set is read from the
 * OPERATOR_CHAT_IDS env (comma/space/newline-separated) that the installer
 * writes, so all three repos consume ONE list instead of hand-maintained
 * divergent copies. The hardcoded list below is only the fail-safe default
 * when that env is unset; it MUST stay in sync with openclaw-onboarding:
 *   install.sh, shared-utils/resolve-owner-chat.sh,
 *   shared-utils/nudge-incomplete-interviews.py,
 *   tests/unit/cron-owner-chat-guard.test.sh
 * Long-term single-source guard: an `openclaw doctor` diff of this resolver
 * against the onboarding resolver (cross-repo — see MSG-03 in the fix spec).
 */
const DEFAULT_OPERATOR_CHAT_IDS = ['5252140759', '6663821679', '6771245262'];

/**
 * Resolve the operator chat-id set from OPERATOR_CHAT_IDS env, falling back to
 * the built-in default. The fallback is intentional and fail-SAFE: an unset or
 * malformed env must never SHRINK the operator set (that would let an operator
 * id resolve as a client owner — the exact leak this list prevents).
 */
function loadOperatorChatIds(): Set<string> {
  const ids = (process.env.OPERATOR_CHAT_IDS ?? '')
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => /^\d{6,20}$/.test(s));
  // Always UNION the built-in defaults so an env list can only ADD operator
  // ids to reject, never drop a known one.
  return new Set([...DEFAULT_OPERATOR_CHAT_IDS, ...ids]);
}

const OPERATOR_CHAT_IDS = loadOperatorChatIds();

function safeIsDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Resolve the live OpenClaw workspace dir the same way the Skill-23 scripts do:
 * env override (OPENCLAW_WORKSPACE_PATH — this module's historical name — then
 * OPENCLAW_WORKSPACE_ROOT, the interview seam's name) → /data/.openclaw/workspace
 * when it EXISTS (VPS/Docker) → $HOME/.openclaw/workspace (Mac/bare install).
 * The previous hardcoded '/data/...' default silently broke every Mac box.
 */
/** Exported for qc-scorer's FIX-21 per-card notify-cooldown state (same sandbox rules). */
export function resolveWorkspaceBase(): string {
  const override =
    process.env.OPENCLAW_WORKSPACE_PATH || process.env.OPENCLAW_WORKSPACE_ROOT;
  if (override && override.trim()) return override.trim();

  // ── SAFETY-02 (belt-and-braces to SAFETY-01): a TEST MAY NOT SEE THE LIVE BOX.
  // Without this, an un-sandboxed test falls through to $HOME/.openclaw and reads
  // the LIVE openclaw.json — which is how a test resolved the operator's REAL chat
  // id in the first place. The smoke suites sandbox the DATABASE but never the
  // config/workspace path. Closing it HERE means that even if the send gate were
  // bypassed, there is no real chat id to send TO: the leak is removed structurally,
  // not just gated. Tests that legitimately need a workspace set the explicit
  // override handled above.
  if (isTestEnvironment()) return path.join(os.tmpdir(), 'cc-notify-test-sandbox');

  const vps = '/data/.openclaw/workspace';
  if (safeIsDir(vps)) return vps;
  return path.join(os.homedir(), '.openclaw', 'workspace');
}

/** The openclaw.json config sits beside the workspace dir (<root>/openclaw.json). */
function resolveConfigPath(): string {
  return path.join(path.dirname(resolveWorkspaceBase()), 'openclaw.json');
}

/** Normalise a candidate chat id to its bare digits; '' when malformed. */
function normalizeChatId(v: unknown): string {
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  const s = String(v).trim().replace(/^telegram:/, '').replace(/^tg:/, '');
  if (!s) return '';
  const digits = s.replace(/^-/, '');
  if (!/^\d{6,20}$/.test(digits)) return '';
  return s;
}

/**
 * Normalise + validate a candidate chat id; '' when invalid or an operator id.
 * `operatorOwnedBox`: on a box whose owner IS an operator (operatorIsOwnerBox()),
 * that operator's own recorded id is the owner; everywhere else an operator id
 * is never an owner.
 */
function validOwnerChatId(v: unknown, operatorOwnedBox = false): string {
  const s = normalizeChatId(v);
  if (!s) return '';
  if (OPERATOR_CHAT_IDS.has(s) && !operatorOwnedBox) return ''; // client-protection guardrail
  return s;
}

/**
 * The INVERSE guard (MSG-07) — the seam that makes the OPERATOR loud without
 * making CLIENTS loud.
 *
 * `validOwnerChatId` rejects OPERATOR ids so an agent can never DM an operator
 * as if they were the client owner. This is its mirror image: a SYSTEM/operator
 * alert target is valid ONLY IF the id IS a known operator id. A client id can
 * therefore NEVER be returned here, which makes it *structurally impossible* for
 * a SYSTEM alert (dispatch failure, block, undeliverable notification) to land in
 * a client's Telegram — MOVE-IN-SILENCE holds by construction, not by convention.
 *
 * Together the two guards partition the chat-id space:
 *   validOwnerChatId    → clients only   (operator ids rejected)
 *   validOperatorChatId → operators only (client ids rejected)
 * Neither can ever leak into the other's channel.
 */
function validOperatorChatId(v: unknown): string {
  const s = normalizeChatId(v);
  if (!s) return '';
  if (!OPERATOR_CHAT_IDS.has(s)) return ''; // a client id is NEVER a system target
  return s;
}

/** First OPERATOR id from an allowFrom-style list (string | array). */
function firstOperatorFromList(list: unknown): string {
  const entries = Array.isArray(list) ? list : list != null ? [list] : [];
  for (const entry of entries) {
    const id = validOperatorChatId(entry as string | number);
    if (id) return id;
  }
  return '';
}

/** One KEY's value from a dotenv-style file ('' when absent). Never logs the file. */
function readDotenvVar(file: string, key: string): string {
  try {
    for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
      const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/);
      if (m && m[1] === key) return m[2].replace(/^(['"])(.*)\1$/, '$2');
    }
  } catch {
    /* absent or unreadable */
  }
  return '';
}

/** openclaw.json → env.vars[key] ('' when absent). Reads that one field only. */
function configEnvVar(key: string): string {
  try {
    const cfg = JSON.parse(fs.readFileSync(resolveConfigPath(), 'utf8')) as Record<string, any>;
    const v = cfg?.env?.vars?.[key];
    return typeof v === 'string' || typeof v === 'number' ? String(v) : '';
  } catch {
    return '';
  }
}

/** The onboarding build state (<workspace>/.workforce-build-state.json), or {}. */
function readBuildState(): Record<string, any> {
  try {
    const d = JSON.parse(
      fs.readFileSync(path.join(resolveWorkspaceBase(), '.workforce-build-state.json'), 'utf8'),
    );
    return d && typeof d === 'object' ? d : {};
  } catch {
    return {};
  }
}

/** Onboarding's owner-sends hold: only an explicit `ownerSendsHold: true` holds. */
export function ownerSendsHeld(): boolean {
  return readBuildState().ownerSendsHold === true;
}

/**
 * Resolve the owner (client) Telegram chat ID from an explicit owner record.
 *
 * Returns null when none exists: the caller then sends nothing to anyone as
 * "the owner" (it records an undeliverable instead). Never guesses from
 * allowFrom order or from whichever chat has a session.
 */
/**
 * The explicit owner record exactly as recorded, WITHOUT the operator-id filter.
 * Used only by the scoped owner mapping (src/lib/auth/owner-mapping.ts): an
 * operator id may become the owner only through that validated record, never
 * by inference from the id alone.
 */
export function resolveExplicitOwnerChatId(): string | null {
  const key = 'OPENCLAW_OWNER_CHAT_ID';
  const root = path.dirname(resolveWorkspaceBase());
  const sources: Array<() => unknown> = [
    () => process.env[key],
    () => readDotenvVar(path.join(process.cwd(), '.env.local'), key),
    () => configEnvVar(key),
    () => readDotenvVar(path.join(root, 'secrets', '.env'), key),
    () => readBuildState().ownerChat,
  ];
  for (const source of sources) {
    const id = normalizeChatId(source() ?? '');
    if (id) return id;
  }
  return null;
}

/** True only for a known operator id (the inverse guard); used by owner mapping. */
export function isKnownOperatorChatId(v: unknown): boolean {
  return !!validOperatorChatId(v);
}

export function resolveOwnerChatId(): string | null {
  const key = 'OPENCLAW_OWNER_CHAT_ID';
  const root = path.dirname(resolveWorkspaceBase());
  const sources: Array<() => unknown> = [
    () => process.env[key],
    () => readDotenvVar(path.join(process.cwd(), '.env.local'), key),
    () => configEnvVar(key),
    () => readDotenvVar(path.join(root, 'secrets', '.env'), key),
    () => readBuildState().ownerChat,
  ];
  const operatorOwnedBox = operatorIsOwnerBox();
  for (const source of sources) {
    const id = validOwnerChatId(source() ?? '', operatorOwnedBox);
    if (id) return id;
  }
  return null;
}

/**
 * Resolve the OPERATOR Telegram chat ID for SYSTEM-audience alerts (MSG-07).
 *
 * ── WHY THIS EXISTS: the operator's own board was structurally MUTE ──────────
 * `resolveOwnerChatId()` rejects operator ids at EVERY source — correctly, so a
 * client box can never DM an operator as if they were the client. But on the
 * OPERATOR's own box, `channels.telegram.allowFrom` contains ONLY operator ids
 * (there is no client on that box). So every source rejected every candidate and
 * `resolveOwnerChatId()` returned null — forever. `notifyOwner()` then hit its
 * `console.warn` and dropped the message on the floor. The live error log carried
 * 501 of those drops, including the operator's own blocked-task notification.
 *
 * The rail built to stop operators spamming clients had made the operator's own
 * board silent. This resolver is the seam: it targets the OPERATOR deliberately,
 * through the `validOperatorChatId` INVERSE guard, so it can only ever return an
 * operator id — never a client's. The client-spam guardrail is untouched.
 *
 * Sources (each passes through the inverse guard):
 *   S0  CC_OPERATOR_CHAT_ID / OPENCLAW_OPERATOR_CHAT_ID env (explicit pin)
 *   S1  openclaw.json → channels.telegram.allowFrom  (first OPERATOR entry)
 *   S1b openclaw.json → commands.ownerAllowFrom      (first OPERATOR entry)
 *
 * Returns null when no operator id is resolvable (e.g. a client box that lists no
 * operator in allowFrom) — in which case SYSTEM alerts fall through to the
 * durable record instead, and still never reach the client.
 */
export function resolveOperatorChatId(): string | null {
  const pinned =
    validOperatorChatId(process.env.CC_OPERATOR_CHAT_ID ?? '') ||
    validOperatorChatId(process.env.OPENCLAW_OPERATOR_CHAT_ID ?? '');
  if (pinned) return pinned;

  try {
    const raw = fs.readFileSync(resolveConfigPath(), 'utf8');
    const cfg = JSON.parse(raw) as Record<string, any>;
    const fromChannel = firstOperatorFromList(cfg?.channels?.telegram?.allowFrom);
    if (fromChannel) return fromChannel;
    const fromCommands = firstOperatorFromList(cfg?.commands?.ownerAllowFrom);
    if (fromCommands) return fromCommands;
    return null;
  } catch {
    return null;
  }
}

/**
 * The operator alert webhook (the one the fleet roll's alerts use): an n8n relay
 * that posts to the operator's own chat through the operator's bot. From env or
 * openclaw.json env.vars: FLEET_OPERATOR_ALERT_URL, else the fleet-standing gate
 * URL with /fleet-standing-check → /fleet-standing-alert; auth is the gate's
 * header + secret. Null when not configured.
 */
function operatorAlertTarget(): { url: string; header: string; secret: string } | null {
  const get = (k: string) => process.env[k] || configEnvVar(k);
  let url = get('FLEET_OPERATOR_ALERT_URL');
  const gate = get('FLEET_STANDING_GATE_URL').replace(/\/+$/, '');
  if (!url && gate.endsWith('/fleet-standing-check')) {
    url = gate.slice(0, -'fleet-standing-check'.length) + 'fleet-standing-alert';
  }
  const secret = get('FLEET_STANDING_GATE_SECRET');
  if (!url || !secret) return null;
  return { url, header: get('FLEET_STANDING_GATE_HEADER') || 'X-Fleet-Standing-Secret', secret };
}

/** The relay's Telegram node sends legacy Markdown: escape its four markers. */
function legacyMarkdownEscape(text: string): string {
  return text.replace(/([_*`[])/g, '\\$1');
}

/**
 * The durable, always-on record of a notification that could NOT be delivered
 * (MSG-07). This is the last rung of the escalation ladder: even with no webhook
 * and no reachable operator chat, a dropped alert must leave a trace a human can
 * find. Failing to notify is itself an alarm — never a `console.warn`.
 *
 * Written as append-only JSONL beside the workspace, and mirrored to
 * console.ERROR (not warn) with a greppable tag. Never throws.
 */
function appendNotificationLog(entry: Record<string, unknown>): void {
  try {
    const dir = resolveWorkspaceBase();
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(
      path.join(dir, 'notification-failures.jsonl'),
      `${JSON.stringify(entry)}\n`,
      'utf8',
    );
  } catch {
    /* durable record is best-effort — the caller's console line already fired */
  }
}

/**
 * U102 (C12.3 item 10, part b) — read-only stats for the durable undeliverable
 * ledger, so a health probe can surface its size "without reading server
 * logs" (spec wording). Resolves the SAME path `appendNotificationLog()`
 * writes to (resolveWorkspaceBase()/notification-failures.jsonl) — never a
 * second, possibly-divergent guess at the file location.
 *
 * Fail-soft: an unreadable/absent file reports `exists: false` with zeroed
 * counters rather than throwing — this is a diagnostic read, never a reason
 * to fail a caller.
 */
export interface NotificationFailuresLogStats {
  /** Absolute path this box resolves the ledger to (diagnostic; callers that
   *  surface stats through an unauthenticated endpoint should omit it). */
  path: string;
  exists: boolean;
  sizeBytes: number;
  lineCount: number;
}

export function getNotificationFailuresLogStats(): NotificationFailuresLogStats {
  const filePath = path.join(resolveWorkspaceBase(), 'notification-failures.jsonl');
  try {
    const stat = fs.statSync(filePath);
    const raw = fs.readFileSync(filePath, 'utf8');
    const lineCount = raw.split('\n').filter((line) => line.trim().length > 0).length;
    return { path: filePath, exists: true, sizeBytes: stat.size, lineCount };
  } catch {
    return { path: filePath, exists: false, sizeBytes: 0, lineCount: 0 };
  }
}

export function recordUndeliverable(kind: string, message: string): void {
  // ATTRIBUTION: an undeliverable alert is the LAST rung — the one a human reads
  // cold, days later, with no other context. It must say which box wrote it.
  // Identity is metadata only and never gates the write (fail-OPEN).
  const identity = resolveBoxIdentity(configEnvVar);
  const line = {
    ts: new Date().toISOString(),
    kind,
    message,
    clientName: identity.clientName,
    boxName: identity.boxName,
    boxId: identity.boxId,
    // Deliberately NO chat ids — this file is diagnostic, not a contact list.
  };
  // LOUD: error-level, distinctive tag. This is the string to alert on.
  console.error('[notify][UNDELIVERABLE] %s — %s', kind, message);
  appendNotificationLog(line);
}

/**
 * ── SAFETY-03: DEDUP + RATE LIMIT for the OPERATOR channel ───────────────────
 *
 * notifySystem()'s operator rung had NEITHER. It always runs, and every call
 * execFile()s a real `openclaw message send`. So a retry loop, a sweep job, or a
 * test suite could fire an unbounded number of real Telegram DMs at the operator's
 * phone — which is exactly what happened. SAFETY-01 stops the TEST-driven flood;
 * this stops the PRODUCTION-driven one, which no env gate can catch.
 *
 * Two independent brakes:
 *   1. TTL DEDUP    — an identical (kind + message) sends at most once per 15m.
 *                     Kills the "same alert 200×" retry-storm shape.
 *   2. TOKEN BUCKET — at most 5 operator DMs per rolling minute. The overflow is
 *                     collapsed and reported as an "N more suppressed" line on the
 *                     next admitted send, so a flood degrades to a COUNT rather
 *                     than a phone full of messages.
 *
 * Suppression is NEVER data loss: every suppressed alert is still appended to
 * notification-failures.jsonl in full (recordSuppressed), so the detail survives
 * on disk even though the DM does not go out.
 */
const DEDUP_TTL_MS = 15 * 60_000;
const BUCKET_WINDOW_MS = 60_000;
const BUCKET_CAPACITY = 5;

const lastSentAt = new Map<string, number>();
let windowStart = 0;
let windowCount = 0;
let windowSuppressed = 0;

/**
 * ── 2026-07-28 LOOPFIX: DURABLE, CROSS-PROCESS throttle state ────────────────
 *
 * WHY: every brake above (dedup map, token bucket) and the digest timer below
 * used to live in MODULE MEMORY. That state is per-process AND per-bundle:
 *   - a pm2 restart resets it;
 *   - Next.js compiles each API route into its own server chunk, so one live
 *     server can hold SEVERAL independent copies of this module;
 *   - every ad-hoc node/tsx process (QC battery, scripts) starts from zero.
 * Net effect, observed live on 2026-07-27: SEVEN byte-identical
 * "1 owner notification undeliverable" digests reached the operator in one
 * evening — each from a fresh module instance whose `lastDigestAt` was 0.
 * An in-memory throttle on a multi-process box is not a throttle.
 *
 * The state file lives beside notification-failures.jsonl in the resolved
 * workspace, so every process that can write the ledger shares ONE throttle.
 * All IO is fail-open (any error falls back to the in-memory behaviour —
 * never a reason to drop or to crash), and writes are tmp+rename so a reader
 * can never see a torn file. Races between two simultaneous processes are
 * accepted: the worst case is ONE extra message, never a flood.
 */
const THROTTLE_STATE_BASENAME = '.notify-throttle.json';

interface DurableThrottleState {
  digest: { lastAt: number; pending: number };
  sent: Record<string, number>;
}

function throttleStatePath(): string {
  return path.join(resolveWorkspaceBase(), THROTTLE_STATE_BASENAME);
}

function readThrottleState(): DurableThrottleState | null {
  try {
    const raw = fs.readFileSync(throttleStatePath(), 'utf8');
    const parsed = JSON.parse(raw) as Partial<DurableThrottleState>;
    return {
      digest: {
        lastAt: Number(parsed?.digest?.lastAt) || 0,
        pending: Number(parsed?.digest?.pending) || 0,
      },
      sent: parsed?.sent && typeof parsed.sent === 'object' ? parsed.sent : {},
    };
  } catch {
    return null; // absent or unreadable — caller falls back / starts fresh
  }
}

function writeThrottleState(state: DurableThrottleState): void {
  try {
    const dir = resolveWorkspaceBase();
    fs.mkdirSync(dir, { recursive: true });
    // Prune dead dedup entries so the file cannot grow without bound.
    const now = Date.now();
    const pruned: Record<string, number> = {};
    for (const fp of Object.keys(state.sent)) {
      if (now - state.sent[fp] < DEDUP_TTL_MS) pruned[fp] = state.sent[fp];
    }
    state.sent = pruned;
    const tmp = path.join(dir, `${THROTTLE_STATE_BASENAME}.tmp-${process.pid}`);
    fs.writeFileSync(tmp, JSON.stringify(state), 'utf8');
    fs.renameSync(tmp, throttleStatePath());
  } catch {
    /* fail-open: durable state is an optimization on top of the in-memory brakes */
  }
}

/** Drop dedup entries older than the TTL so the map cannot grow without bound. */
function pruneDedup(now: number): void {
  // forEach, not for..of: the repo's tsconfig target predates downlevelIteration,
  // so iterating a Map directly does not compile. Deleting during forEach is safe.
  lastSentAt.forEach((ts, fp) => {
    if (now - ts >= DEDUP_TTL_MS) lastSentAt.delete(fp);
  });
}

type Admission = { admit: boolean; reason?: string; suffix?: string };

/** Decide whether ONE operator-bound alert may actually be sent right now. */
function admitOperatorSend(kind: string, message: string): Admission {
  const now = Date.now();

  const fp = createHash('sha1').update(`${kind} ${message}`).digest('hex');
  const last = lastSentAt.get(fp);
  if (last !== undefined && now - last < DEDUP_TTL_MS) {
    return { admit: false, reason: 'duplicate' };
  }

  // 2026-07-28 LOOPFIX: cross-process dedup. The in-memory map above only
  // protects THIS module instance; the durable state file protects the box.
  // Identical (kind + message) now goes out at most once per TTL no matter
  // how many processes, restarts, or route bundles are involved.
  const durable = readThrottleState();
  if (durable) {
    const durableLast = durable.sent[fp];
    if (durableLast !== undefined && now - durableLast < DEDUP_TTL_MS) {
      lastSentAt.set(fp, durableLast); // teach this instance what the box knows
      return { admit: false, reason: 'duplicate' };
    }
  }

  // Roll the rate-limit window, carrying forward whatever we swallowed inside it.
  let suffix: string | undefined;
  if (now - windowStart >= BUCKET_WINDOW_MS) {
    if (windowSuppressed > 0) {
      suffix =
        `\n\n(+${windowSuppressed} more operator alert${windowSuppressed === 1 ? '' : 's'} ` +
        `suppressed in the previous minute — full detail in notification-failures.jsonl)`;
    }
    windowStart = now;
    windowCount = 0;
    windowSuppressed = 0;
  }

  if (windowCount >= BUCKET_CAPACITY) {
    windowSuppressed += 1;
    return { admit: false, reason: 'rate_limited' };
  }

  windowCount += 1;
  lastSentAt.set(fp, now);
  pruneDedup(now);
  // 2026-07-28 LOOPFIX: record the admission durably so every OTHER process on
  // this box sees it (fail-open — an IO error just means in-memory-only).
  const durableState = readThrottleState() ?? {
    digest: { lastAt: 0, pending: 0 },
    sent: {},
  };
  durableState.sent[fp] = now;
  writeThrottleState(durableState);
  return { admit: true, suffix };
}

/** A suppressed alert still leaves its FULL content on disk — quietly. */
function recordSuppressed(kind: string, reason: string, message: string): void {
  appendNotificationLog({
    ts: new Date().toISOString(),
    kind,
    suppressed: reason,
    message,
  });
}

/**
 * TEST-ONLY: reset the throttles above.
 *
 * They are module-level and deliberately long-lived — in production this module
 * loads once per process and the brakes must persist for the whole run. But a test
 * file re-importing the module does NOT reliably get a fresh instance, so without
 * this reset one test's counters silently starve the next one's (a suppressed send
 * is indistinguishable from a send that never happened). Call it when installing a
 * send double.
 */
export function __resetNotifyThrottleForTests(): void {
  lastSentAt.clear();
  windowStart = 0;
  windowCount = 0;
  windowSuppressed = 0;
  undeliverableSinceDigest = 0;
  lastDigestAt = 0;
  // 2026-07-28 LOOPFIX: also clear the DURABLE state file, which in a test
  // run lives in the tmp sandbox (resolveWorkspaceBase) and would otherwise
  // leak throttle state between test files exactly like the module state did.
  try {
    fs.unlinkSync(throttleStatePath());
  } catch {
    /* absent is fine */
  }
}

/**
 * Why an `openclaw message send` child failed, in words. Node's bare
 * "Command failed: openclaw message send ..." hides the three very different
 * causes: our own timeout killing a slow CLI (killed + SIGTERM, no stderr),
 * the CLI missing (ENOENT), and the CLI exiting non-zero (exit code + stderr).
 * Never includes the message text or chat id.
 */
export function describeSendFailure(
  err: { message: string; killed?: boolean; signal?: string | null; code?: string | number | null },
  stderr?: string | Buffer,
  timeoutMs: number = OWNER_SEND_TIMEOUT_MS,
  redact?: string,
): string {
  let raw = String(stderr ?? '');
  if (redact) raw = raw.split(redact).join('[message]');
  const tail = raw.trim().split('\n').slice(-2).join(' | ').slice(0, 300);
  if (err.killed || err.signal) {
    return `timeout: the openclaw CLI did not finish within ${timeoutMs}ms and was killed (${err.signal ?? 'signal'}); the gateway is likely busy${tail ? `; stderr: ${tail}` : ''}`;
  }
  if (err.code === 'ENOENT') return 'the openclaw CLI was not found on PATH';
  if (typeof err.code === 'number') return `the openclaw CLI exited with code ${err.code}${tail ? `; stderr: ${tail}` : ''}`;
  return `${err.message}${tail ? `; stderr: ${tail}` : ''}`;
}

/**
 * Send a Telegram message to a specific chat via `openclaw message send`.
 *
 * MSG-01: this is FIRE-AND-FORGET. The send is dispatched with async
 * `execFile` and NOT awaited, so a slow or hung gateway can never block the
 * Node event loop — a burst of DONE reports no longer serializes into 10s
 * stalls (P32/P39). Send errors are swallowed by the internal callback: the
 * module contract is BEST-EFFORT and callers must never roll back DB state on
 * a failed send.
 *
 * @returns true when a send was DISPATCHED to the gateway (chat present, not
 *   disabled); false when suppressed. Because the send is not awaited, `true`
 *   means "attempted", not "confirmed delivered" — consistent with the
 *   best-effort contract (even the previous sync path only confirmed the CLI
 *   exit, never actual Telegram delivery). Never throws.
 */
export function notifyTelegram(opts: {
  chatId: string;
  message: string;
}): boolean {
  // SAFETY-01: refuses on the explicit mute AND inside any test runner. This is
  // the SINGLE choke point for every Telegram send in this module (notifyOwner,
  // notifyOwnerDone and notifySystem all funnel through here), so guarding it
  // guarantees no code path in a test can reach a real phone.
  if (ownerSendsSuppressed()) {
    return false;
  }
  if (!validOperatorChatId(opts.chatId) && ownerSendsHeld()) {
    appendNotificationLog({ ts: new Date().toISOString(), kind: 'owner_send_held', message: opts.message });
    return false;
  }
  execFile(
    'openclaw',
    [
      'message',
      'send',
      '--channel',
      'telegram',
      // `--target` / `--message` are the real CLI flags (openclaw 2026.x).
      // The previous `--to` / `--text` flags do not exist — commander
      // rejected them, so every owner send silently failed.
      '--target',
      opts.chatId,
      '--message',
      opts.message,
    ],
    { timeout: OWNER_SEND_TIMEOUT_MS },
    (err, _stdout, stderr) => {
      if (err) {
        console.error(
          '[notify] Telegram send failed (chatId=%s): %s',
          opts.chatId,
          describeSendFailure(err, stderr, OWNER_SEND_TIMEOUT_MS, opts.message),
        );
      }
    },
  );
  return true;
}

/**
 * How long the session lane waits for the gateway connect before giving up.
 * Mirrors ceo-chat/gateway.ts's CONNECT_TIMEOUT_MS default and shares its env
 * knob so a box that tunes one tunes both.
 */
const SESSION_CONNECT_TIMEOUT_MS = Number(process.env.CEO_CHAT_CONNECT_TIMEOUT_MS || 8_000);

/**
 * Send a message INTO an OpenClaw gateway session, addressed by session key.
 *
 * ── WHY THIS EXISTS ────────────────────────────────────────────────────────
 * `notifyTelegram` can only reach someone who has a Telegram chat id. A
 * requester who came in over WEBCHAT has none — they exist only as a live
 * gateway session — so every lane that wanted to reach them fell back to an
 * operator channel or to silence. This is the second lane, and the ONLY thing
 * it does differently is the address.
 *
 * ── TRANSPORT: REUSED, NOT INVENTED ────────────────────────────────────────
 * Exactly the mechanism `src/lib/ceo-chat/gateway.ts` already drives for every
 * "My AI CEO" turn: `getOpenClawClient()` on the box's own loopback gateway,
 * then `sessions.create` (idempotent per key) followed by `sessions.send`
 * ({ key, message } — `message`, not `content`, is the required field on this
 * gateway version). No new transport, no new auth, no new URL: the same
 * OPENCLAW_GATEWAY_URL default and the same connect-with-auto-pair handshake.
 *
 * ── CONTRACT: identical to notifyTelegram's, deliberately ──────────────────
 * The requester lanes that call this (`trust-engine.ts`) are synchronous by
 * signature, so this is FIRE-AND-FORGET in the same sense notifyTelegram is:
 * it starts the work and returns immediately. `true` means DISPATCHED (a real
 * session key, sends not suppressed) — "attempted", never "confirmed
 * delivered" — exactly what notifyTelegram's own execFile path promises. The
 * async chain carries its own terminal `.catch()`, so a gateway that is down
 * logs and dies there; it can never surface as an unhandled rejection that
 * takes the process with it. Never throws.
 *
 * SAFETY-01 parity: gated on the SAME `ownerSendsSuppressed()` choke point as
 * every Telegram send, so no test run can reach a live gateway session either.
 *
 * ── G25: A NOTICE SHOWS AS A NOTICE, NOT AS THE OWNER TYPING ────────────────
 * `sessions.send` is an INPUT lane: everything it carries lands in the session
 * as a user turn with no provenance, which the gateway and the OpenClaw app
 * both read as `external_user` (src/sessions/input-provenance.ts
 * INPUT_PROVENANCE_KIND_VALUES). So a board notice typed into a session looked
 * to the person — and to the agent — exactly like the owner had typed it, and
 * the agent answered it as if the client had spoken. That is the G25 order:
 * "a chat notice shows as a notice" (the DEC 6 row F13/E13 item, excluded on
 * December 6, live again under Canary step 9).
 *
 * The fix rides the lane the gateway already ships for host-generated input:
 * `chat.send` accepts `systemInputProvenance` (ChatSendParamsSchema ->
 * InputProvenanceSchema, kind `internal_system`), and the app renders every
 * user turn carrying that kind as a NOTICE — label, icon, no user bubble, and
 * no `startsTurn` unless the source declares one (control-ui chat projection,
 * `i?.kind!==`internal_system`` branch). `sessions.send` has no such field:
 * SessionsSendParamsSchema is a CLOSED {key,agentId,message,mentions,thinking,
 * attachments,timeoutMs,idempotencyKey} object, so provenance cannot be added
 * there without a gateway change.
 *
 * Chosen deliberately:
 *   - `sourceTool: 'board_notice'`, `sourceChannel: 'openclaw-cc'` name this
 *     sender so the notice is attributable and the app's display projection
 *     keeps it visible (sessions_state-style sourceTools are the ones it hides).
 *   - SENT ONCE. The old lane created the session first (`sessions.create`)
 *     then sent; `chat.send` creates a missing session itself
 *     (createAgentMainSessionForSend), so a second create is gone, not added.
 *   - `idempotencyKey` is derived from the message, so a retry of the SAME
 *     notice is deduped by the gateway rather than posted twice.
 *   - The notice is NOT durable unless the gateway answers. The old lane
 *     returned `true` on dispatch only; a gateway that refused a
 *     closed-schema payload still "succeeded" and the notice was lost in the
 *     `.catch()`. This lane records the outcome durably so a refused notice is
 *     an alarm, not silence — the exact failure this whole order exists to end.
 */

/**
 * Send a message INTO an OpenClaw gateway session as an ORDINARY input.
 *
 * Kept unchanged for callers that must post as the requester (the trust
 * engine's report-back lanes). A NOTICE goes through `notifySessionNotice`
 * below instead — see the G25 note above for why `sessions.send` cannot carry
 * the provenance that makes a notice render as a notice.
 */
export function notifySession(opts: {
  sessionKey: string;
  message: string;
}): boolean {
  if (ownerSendsSuppressed()) {
    return false;
  }
  if (ownerSendsHeld()) {
    appendNotificationLog({ ts: new Date().toISOString(), kind: 'owner_send_held', message: opts.message });
    return false;
  }
  const sessionKey = (opts.sessionKey ?? '').trim();
  if (!sessionKey) return false;

  // Dynamic import: the gateway client pulls in a WebSocket stack, and this
  // module is imported by nearly everything. Loading it lazily keeps that cost
  // (and any module-level side effect) on the one path that actually sends —
  // the same reason gateway.ts imports it inside probe()/forward().
  void (async () => {
    const { getOpenClawClient } = await import('@/lib/openclaw/client');
    const client = getOpenClawClient({
      id: '__self__',
      url: process.env.OPENCLAW_GATEWAY_URL || 'ws://127.0.0.1:18789',
    });
    if (!client.isConnected()) {
      await Promise.race([
        client.connectWithAutoPair(),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error(`gateway connect timed out after ${SESSION_CONNECT_TIMEOUT_MS}ms`)),
            SESSION_CONNECT_TIMEOUT_MS,
          ),
        ),
      ]);
    }
    // Idempotent per key — a repeat send to the same session reuses the same
    // gateway-side thread rather than forking a new one.
    await client.call('sessions.create', { key: sessionKey });
    await client.call('sessions.send', { key: sessionKey, message: opts.message });
  })().catch((err: unknown) => {
    console.error(
      '[notify] gateway session send failed (sessionKey=%s): %s',
      sessionKey,
      err instanceof Error ? err.message : String(err),
    );
  });

  return true;
}

/**
 * A stable key for one notice, so re-dispatching the SAME notice is deduped by
 * the gateway instead of posted twice. Not cryptographic: the gateway only
 * needs equality within one box.
 */
export function noticeIdempotencyKey(sessionKey: string, message: string): string {
  const digest = createHash('sha256').update(`${sessionKey}\u0000${message}`).digest('hex').slice(0, 32);
  return `board-notice:${digest}`;
}

/** What the gateway answered for one notice. Recorded, never guessed. */
export interface SessionNoticeReceipt {
  /** `delivered` only when the gateway accepted the notice on the wire. */
  status: 'delivered' | 'refused' | 'suppressed' | 'held';
  /** The method the notice was posted through. Always `chat.send` on success. */
  method: 'chat.send' | 'none';
  /** Why it was not delivered; never contains the message text or a secret. */
  reason?: string;
}

/**
 * Post ONE notice into a session so it renders as a notice (G25).
 *
 * Same gates as notifySession (SAFETY-01 test refusal, owner-sends hold) and
 * the same fire-and-forget contract: returns a promise the caller MAY await for
 * a receipt; the internal chain never throws. `notifySession` remains for
 * callers that must post as an ordinary input; this is the notice lane.
 *
 * `client` is injectable ONLY so a unit test can stand a double where the
 * gateway client would be; production callers omit it and the same lazily
 * imported singleton is used. Nothing about the call shape changes.
 */
export interface NoticeClient {
  isConnected(): boolean;
  connectWithAutoPair(): Promise<void>;
  call(method: string, params?: Record<string, unknown>): Promise<unknown>;
}

export async function notifySessionNotice(opts: {
  sessionKey: string;
  message: string;
  client?: NoticeClient;
}): Promise<SessionNoticeReceipt> {
  if (ownerSendsSuppressed()) return { status: 'suppressed', method: 'none' };
  if (ownerSendsHeld()) {
    appendNotificationLog({ ts: new Date().toISOString(), kind: 'owner_send_held', message: opts.message });
    return { status: 'held', method: 'none' };
  }
  const sessionKey = (opts.sessionKey ?? '').trim();
  if (!sessionKey) return { status: 'refused', method: 'none', reason: 'no session key' };

  try {
    let client = opts.client;
    if (!client) {
      const { getOpenClawClient } = await import('@/lib/openclaw/client');
      client = getOpenClawClient({
        id: '__self__',
        url: process.env.OPENCLAW_GATEWAY_URL || 'ws://127.0.0.1:18789',
      }) as unknown as NoticeClient;
    }
    if (!client.isConnected()) {
      await Promise.race([
        client.connectWithAutoPair(),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error(`gateway connect timed out after ${SESSION_CONNECT_TIMEOUT_MS}ms`)),
            SESSION_CONNECT_TIMEOUT_MS,
          ),
        ),
      ]);
    }
    // One call. chat.send creates a missing session itself, marks the input
    // with the host-generated provenance kind the app renders as a notice,
    // and dedupes a re-dispatched notice on idempotencyKey.
    await client.call('chat.send', {
      sessionKey,
      message: opts.message,
      idempotencyKey: noticeIdempotencyKey(sessionKey, opts.message),
      systemInputProvenance: {
        kind: 'internal_system',
        sourceTool: 'board_notice',
        sourceChannel: 'openclaw-cc',
      },
    });
    appendNotificationLog({ ts: new Date().toISOString(), kind: 'session_notice_delivered', detail: 'chat.send accepted' });
    return { status: 'delivered', method: 'chat.send' };
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    console.error('[notify] session notice refused (sessionKey=%s): %s', sessionKey, reason);
    appendNotificationLog({ ts: new Date().toISOString(), kind: 'session_notice_refused', detail: reason.slice(0, 300) });
    return { status: 'refused', method: 'none', reason };
  }
}

/**
 * ── SAFETY-04: the UNDELIVERABLE escalation, de-fanged ───────────────────────
 *
 * KEEP the escalation (MSG-07 exists because ~501 alerts were once silently
 * dropped — do NOT revert it), but KILL the verbatim 1:1 relay.
 *
 * The old code forwarded the FULL task payload to the operator, one DM per
 * undeliverable notification. On the operator's own box `resolveOwnerChatId()` is
 * structurally ALWAYS null (every source rejects operator ids, and his box has no
 * client in `allowFrom`), so EVERY owner notification became an operator DM
 * carrying the whole task body. That is the flood — and note it is a PRODUCTION
 * flood, not just a test one: SAFETY-01 would not have stopped it.
 *
 * Now: the durable JSONL record is written UNCONDITIONALLY with the full content
 * (nothing is ever lost), while the operator gets an AGGREGATED, rate-limited
 * DIGEST carrying a COUNT and a POINTER — never the payload.
 */
const DIGEST_INTERVAL_MS = 15 * 60_000;
let undeliverableSinceDigest = 0;
let lastDigestAt = 0;

/**
 * 2026-07-28 LOOPFIX — structural SELF-FEED break. A failure to notify must
 * NEVER be able to travel back through the notification path that just
 * failed. Today's call graph is already acyclic (notifySystem terminates at
 * the durable record), but this guard makes the property survive future
 * edits: while an escalation is being emitted, any nested escalation attempt
 * degrades to the durable record and stops.
 */
let escalationInFlight = false;

function escalateUndeliverableOwner(reason: string, message: string): void {
  // 1. DURABLE, UNCONDITIONAL, FULL CONTENT. Never rate-limited, never dropped.
  //    This is the record whose absence made MSG-07 necessary; it stays as loud.
  recordUndeliverable('owner_undeliverable', message);

  if (escalationInFlight) return; // self-feed break: the record above is the floor

  // 2. The operator digest — aggregated, and rate-limited by DURABLE state
  //    (2026-07-28 LOOPFIX). The previous in-memory `lastDigestAt` reset to 0
  //    in every new process and in every Next.js route bundle, so N fresh
  //    module instances sent N identical digests (observed: 7 in one evening).
  //    The state file beside notification-failures.jsonl is shared by every
  //    process on the box; in-memory remains the fallback when IO fails.
  const now = Date.now();
  const durable = readThrottleState();
  let n: number;
  if (durable) {
    durable.digest.pending += 1;
    if (now - durable.digest.lastAt < DIGEST_INTERVAL_MS) {
      writeThrottleState(durable); // fold into the next digest — box-wide
      return;
    }
    n = durable.digest.pending;
    durable.digest.lastAt = now;
    durable.digest.pending = 0;
    writeThrottleState(durable);
  } else {
    // Durable state unavailable (first run or IO error) — seed it, then apply
    // the in-memory fallback so behaviour is never worse than before.
    undeliverableSinceDigest += 1;
    writeThrottleState({
      digest: { lastAt: now, pending: 0 },
      sent: {},
    });
    if (now - lastDigestAt < DIGEST_INTERVAL_MS) return; // fold into the next digest
    n = undeliverableSinceDigest;
    lastDigestAt = now;
    undeliverableSinceDigest = 0;
  }

  // NOTE the deliberate absence of `message`. Forwarding it IS the bug.
  escalationInFlight = true;
  try {
    notifySystem(
      `${n} owner notification${n === 1 ? '' : 's'} undeliverable (${reason}) — ` +
        `see notification-failures.jsonl for full detail. No client message was sent.`,
      { agent: 'notify', action: 'escalate' },
    );
  } finally {
    escalationInFlight = false;
  }
}

/** Private owner delivery never logs payloads or escalates them to another audience.
 * Accepted requires a matching gateway acknowledgement; every attempted failure
 * is uncertain because the gateway may have delivered before losing its reply.
 */
export async function notifyOwnerPrivate(opts: {
  companyId: string;
  expectedChatId: string;
  message: string;
}): Promise<{ status: 'accepted'; messageId: string } | { status: 'uncertain' | 'not-dispatched' }> {
  if (ownerSendsSuppressed() || ownerSendsHeld() || process.env.MC_COMPANY_ID !== opts.companyId ||
      !opts.expectedChatId || resolveOwnerChatId() !== opts.expectedChatId) {
    return { status: 'not-dispatched' };
  }
  return new Promise((resolve) => {
    try {
      execFile('openclaw', ['message', 'send', '--channel', 'telegram',
        '--target', opts.expectedChatId, '--message', opts.message, '--json'],
      { timeout: Math.min(OWNER_SEND_TIMEOUT_MS, 120_000), maxBuffer: 1024 * 1024 },
      (error, stdout) => {
        // Deliberately NO logging here: the message is a private sign-in link and
        // the CLI echoes it on stderr. The caller records the uncertain receipt.
        if (error) { resolve({ status: 'uncertain' }); return; }
        try {
          const payload = JSON.parse(stdout);
          const data = payload?.payload ?? payload?.result ?? payload;
          const badStatus = (value: { status?: string }) =>
            ['suppressed', 'failed', 'partial', 'pending'].includes(value?.status ?? '');
          const messageId = data?.messageId ?? data?.message_id;
          const target = data?.chatId ?? data?.chat_id ?? data?.to ?? data?.target;
          const channel = data?.channel ?? payload?.channel ?? 'telegram';
          const accepted = payload && data && payload.ok !== false && data.ok !== false &&
            payload.dryRun !== true && data.dryRun !== true && !badStatus(payload) && !badStatus(data) &&
            ['string', 'number'].includes(typeof messageId) && String(messageId).trim() &&
            String(target) === opts.expectedChatId && channel === 'telegram';
          resolve(accepted ? { status: 'accepted', messageId: String(messageId) } : { status: 'uncertain' });
        } catch { resolve({ status: 'uncertain' }); }
      });
    } catch { resolve({ status: 'uncertain' }); }
  });
}

/**
 * Convenience: resolve the owner chat ID then send.
 *
 * Logs a warning (does NOT throw) when chat ID is unavailable.
 *
 * @returns true if sent, false if chat ID missing or send failed.
 */
export function notifyOwner(message: string): boolean {
  // An explicit mute (CI, unit tests) is a DELIBERATE suppression, not a failed
  // delivery — it must not raise an alarm or write an undeliverable record.
  // Only a genuine inability to deliver escalates.
  // NOTE (SAFETY-01): deliberately gated on the ENV VAR ONLY — NOT on
  // ownerSendsSuppressed(). The test-runner refusal belongs at the single point
  // that actually spawns the CLI (notifyTelegram). Short-circuiting HERE would
  // also skip the MSG-07 undeliverable-escalation below, which is a LOCAL side
  // effect (a durable record + an operator-only notifySystem alarm), not a
  // phone send — and which MSG-07's tests legitimately exercise. Leaving this
  // path intact costs nothing: its escalation funnels into notifyTelegram,
  // where the test-runner hard-refuse stops the actual send.
  if (process.env.OWNER_NOTIFY_TELEGRAM_DISABLED === '1') return false;

  // ── 2026-07-28 LOOPFIX: FIXTURE MESSAGES NEVER REACH A HUMAN ───────────────
  // Every QC-battery / break-it probe stamps its payload with the RFC-2606
  // reserved host `example.invalid` ("Where to find it: https://example.invalid/p").
  // 40 of the 42 undeliverable records that flooded the operator's Telegram on
  // 2026-07-27 were exactly these probes. A message pointing at a reserved
  // fixture host is by definition not for a human: record it durably (so the
  // battery still has its evidence trail) and stop — no owner send, no
  // operator digest, no escalation.
  if (message.includes('example.invalid')) {
    appendNotificationLog({
      ts: new Date().toISOString(),
      kind: 'owner_notify_fixture_suppressed',
      message,
    });
    return false;
  }

  const chatId = resolveOwnerChatId();
  if (!chatId) {
    // ── MSG-08: OPERATOR'S OWN BOARD — deliver cleanly, once, no wrapper. ────
    // Explicit opt-in only (see operatorIsOwnerBox() above). A client box never
    // sets CC_OPERATOR_IS_OWNER, so this branch is a no-op there and behaviour
    // is byte-for-byte unchanged from before this fix. `resolveOperatorChatId()`
    // can only ever return a known OPERATOR id (validOperatorChatId inverse
    // guard) — never a client's — so this can never become client spam even on
    // a misconfigured box.
    if (operatorIsOwnerBox()) {
      const operatorChatId = resolveOperatorChatId();
      if (operatorChatId) {
        return notifyTelegram({ chatId: operatorChatId, message });
      }
      // Flag set but no operator id resolvable either — fall through to the
      // durable UNDELIVERABLE escalation below so the alert is never lost.
    }

    // ── MSG-07: NEVER SILENTLY DROP ─────────────────────────────────────────
    // This was a `console.warn` + `return false`. Every automated caller
    // (task-dispatcher, qc-scorer ×2, all 5 owner-reports helpers) throws that
    // boolean away, so an undeliverable alert simply ceased to exist — 501 of
    // them in the live error log, including a blocked-task notification the
    // operator never saw.
    //
    // Failing to notify is itself an alarm. Escalate to the SYSTEM channel,
    // which is operator-only by construction (validOperatorChatId) and so can
    // never turn this into client spam. Fixing it HERE — at the source — repairs
    // every automated caller at once, rather than at eight call sites.
    //
    // SAFETY-04: aggregated DIGEST, not the verbatim payload (see above).
    escalateUndeliverableOwner('no owner chat resolvable', message);
    // Still `false`: callers that DO check (e.g. interview/send-link) must keep
    // reporting "owner not reachable" to the user. The escalation is additive.
    return false;
  }
  if (ownerSendsHeld()) {
    appendNotificationLog({ ts: new Date().toISOString(), kind: 'owner_send_held', message });
    return false;
  }
  const dispatched = notifyTelegram({ chatId, message });
  if (!dispatched && !ownerSendsSuppressed()) {
    // A GENUINE non-dispatch — record it rather than lose it (SAFETY-04 digest).
    //
    // The `!ownerSendsSuppressed()` guard matters: with SAFETY-01, notifyTelegram
    // returns false for EVERY send inside a test runner. Escalating on that would
    // turn a DELIBERATE suppression into a false "undeliverable" alarm on every
    // test that notifies an owner — crying wolf in the very ledger a human is
    // meant to trust. A mute is not a delivery failure.
    escalateUndeliverableOwner('gateway send not dispatched', message);
  }
  return dispatched;
}

/** Notification audience. SYSTEM alerts are operator concerns and must NEVER
 *  reach a client Telegram (MOVE-IN-SILENCE). */
export type NotifyAudience = 'OWNER' | 'SYSTEM';

/**
 * D14 — a REQUESTER-ORIGIN delivery target: the recorded conversation a task
 * actually came from (its canonical origin record), never a global owner
 * destination. `route` names the lane:
 *   chat      → the requester's chat id (Telegram), via notifyTelegram
 *   session   → an OpenClaw-app / webchat gateway session key, via notifySession
 *   hq-chat   → the private Headquarters bound session (its address IS the
 *               session key; a route with no bound address REFUSES and never
 *               downgrades to a public transport)
 */
export interface DeliveryTarget {
  address: string;
  channel: string;
  route: 'chat' | 'session' | 'hq-chat';
}

/**
 * Deliver a report to its recorded requester origin (D14).
 *
 * Contract mirrors notifyOwner's deliberately:
 *   - BEST-EFFORT: never throws, returns whether a send was DISPATCHED.
 *   - GATEWAY-ONLY: same transports as every other send (notifyTelegram /
 *     notifySession), same SAFETY-01 test-runner refusal, same OWNER-SENDS hold.
 *   - A route that exists but names NO addressable destination REFUSES — it
 *     must never quietly fall back to a global owner Telegram destination
 *     (spec 5.4 / D14). The caller decides whether an owner fallback applies
 *     (it does only when the task has NO origin record at all).
 *   - Existing failure logging/escalation is PRESERVED: a genuine non-dispatch
 *     escalates through the same de-fanged digest path as notifyOwner.
 */
export function notifyOrigin(target: DeliveryTarget, message: string): boolean {
  const address = (target.address ?? '').trim();
  if (!address) {
    appendNotificationLog({
      ts: new Date().toISOString(),
      kind: 'origin_send_refused',
      message: `route=${target.route} channel=${target.channel} names no addressable destination — no owner fallback`,
    });
    return false;
  }
  const dispatched =
    target.route === 'chat'
      ? notifyTelegram({ chatId: address, message })
      : notifySession({ sessionKey: address, message });
  if (!dispatched && !ownerSendsSuppressed()) {
    // Same rule as notifyOwner: a deliberate mute/hold is not a delivery
    // failure; a genuine non-dispatch is, and must not be lost silently.
    escalateUndeliverableOwner(`requester origin send not dispatched (${target.route})`, message);
  }
  return dispatched;
}

/**
 * MSG-06 / SWEEP-06 — the SYSTEM (operator) notification channel.
 *
 * SYSTEM-audience alerts (dispatch-block-at-cap, silent-failure escalations,
 * stuck-in-progress) are an OPERATOR concern and must NEVER reach the client
 * owner DM (MOVE-IN-SILENCE). This routes them to the Rescue Rangers
 * escalation webhook when configured; otherwise it logs server-side and DROPS
 * the message. It deliberately does NOT fall back to notifyOwner() — that is
 * the client's chat, and a SYSTEM alert there is the breach SWEEP-06 fixes.
 *
 * Fire-and-forget (does not await the POST); never throws.
 *
 * Cross-lane consumers (see fix-spec SWEEP-06 / MSG-06 — wired by the integrator):
 *   • task-dispatcher.ts recordDispatchFailure(): calls notifySystem() instead
 *     of notifyOwner() when `audience === 'SYSTEM'`.
 *   • jobs/stuck-in-progress-sweep.ts + jobs/stale-task-sweep.ts: route their
 *     operator escalations through notifySystem() (via notifyByAudience below).
 *
 * @returns true when dispatched to the rescue webhook; false when no webhook
 *   is configured (the alert is logged and dropped — never sent to the client).
 */
/**
 * 2026-10-02 RR-INTAKE MUTE: Rescue Rangers is ONLY for a client's AGENT that has
 * a real problem it cannot solve. A box's own board housekeeping (stale/blocked
 * cards, missing SOP/persona/triad grooming, board hygiene, QC holds/starvation,
 * stop-card notices, persona-grounding sweeps) is NOT an agent problem: RR-02
 * cannot match it to an agent (unmatched_identity) and pages the operator.
 * Those alerts stay on the box (rung 3 durable record + its own board).
 */
const RR_HOUSEKEEPING_AGENTS = new Set([
  'stale-task-sweep', 'board-hygiene', 'stuck-in-progress-sweep', 'intake-advance-sweep',
  'operator-column-age-digest', 'qc-scorer', 'audience-confirm', 'manual-dispatch', 'createTaskCore',
  // F51 (2026-10): board/engine chatter that still sends action 'escalate'. (Event-typed
  // callers such as social-publish-dispatcher need no entry: the allow-list drops them.)
  'board-jobs-watchdog', 'stage-timings-ingest', 'trust-engine',
]);
const RR_HOUSEKEEPING_MESSAGE =
  /^\s*\[(stale-|stopped|stuck-in-progress|silent-failure|qc|audience-confirm|persona|triad|groom|board-hygiene|dispatch-cap|routed_but_not_dispatched|podcast_)/i;

export function isBoardHousekeepingAlert(
  message: string,
  meta?: { agent?: string; action?: string },
): boolean {
  return RR_HOUSEKEEPING_AGENTS.has(meta?.agent ?? '') || RR_HOUSEKEEPING_MESSAGE.test(message);
}

/**
 * F51 (2026-10) — ALLOW-LIST for rung 1. Rescue Rangers gets an alert only when
 * the caller says so explicitly (`meta.action === 'escalate'`) AND it is not board
 * housekeeping. `meta.action` is otherwise an event type ('qc_starved',
 * 'daily_digest', 'publish_failed', 'grounding_degraded'...), never a request to
 * page: those, and calls with no meta at all, stay on the box (rung 3 record).
 * Replaces the old deny-list-only rule, which let every new event type through.
 */
export function shouldPostToRescueRangers(
  message: string,
  meta?: { agent?: string; action?: string },
): boolean {
  return meta?.action === 'escalate' && !isBoardHousekeepingAlert(message, meta);
}

export function notifySystem(
  message: string,
  meta?: { agent?: string; action?: string },
): boolean {
  let dispatched = false;

  // ── RUNG 1: Rescue Rangers escalation webhook (when configured). ───────────
  //
  // SAFETY-06: gated on isTestEnvironment() too. This rung is an outbound HTTP POST
  // to a LIVE escalation endpoint, and it was the one send path with NO gate of any
  // kind — SAFETY-01 guards notifyTelegram(), not fetch(). If RESCUE_RANGERS_WEBHOOK_URL
  // is present in the environment (a real box, a .env, an inherited shell), a plain
  // `npm run test:unit` POSTs real escalations to it. That is exactly why ~14 test
  // files hand-`delete` this env var at module scope: they are each patching a hole
  // the module itself left open. Closing it HERE makes those 14 deletions redundant
  // rather than load-bearing — no test can page the on-call channel by omission.
  //
  // ESCAPE HATCH (same contract as RUNG 2 / notifyTelegram, MSG-01): a test that
  // deliberately exercises this rung — and has already replaced globalThis.fetch
  // with a double so no packet can leave the process — opts back in with
  // OWNER_NOTIFY_ALLOW_SEND_IN_TEST=1. Default-off still protects the ~14 files
  // that only `delete` the env var; only an explicit opt-in (which by convention
  // is coupled to installing the fetch double) can fire the POST in a test run.
  const webhookUrl = shouldPostToRescueRangers(message, meta) ? process.env.RESCUE_RANGERS_WEBHOOK_URL : undefined;
  if (webhookUrl && (!isTestEnvironment() || process.env.OWNER_NOTIFY_ALLOW_SEND_IN_TEST === '1')) {
    // ATTRIBUTION (FIX-5): the body used to carry ONLY {action, agent, message}.
    // No client. No box. So every escalation from every box in the fleet arrived
    // anonymous: the operator could not tell WHOSE box was screaming (during a
    // live flood the source was found only by tracing the webhook's x-real-ip),
    // and the receiver had no key to enforce the documented "25 exchanges per
    // client per day" cap — so ALL boxes shared ONE counter and a single runaway
    // box could eat the whole fleet's escalation budget.
    //
    // The identity fields below are the SAME ones every box's AGENTS.md
    // escalation block already sends (clientName / agentName / boxName / boxType
    // — see fleet-heartbeat/scripts/propagate-rescue-webhook.sh); the Command
    // Center was simply the one caller omitting them. `boxId` is the derived
    // stable `<client>:<box>` slug the receiver should key its per-client cap and
    // dedup on. Every value is resolved from env / the box's own config at
    // runtime — no client is named in this repo.
    //
    // FAIL-OPEN: resolveBoxIdentity() never throws and degrades to
    // `unknown-client` / `unknown-box`. Identity is metadata on an ALARM and can
    // never be a reason NOT to escalate.
    const identity = resolveBoxIdentity(configEnvVar);
    // Fire-and-forget: do not await; swallow any error (best-effort, never throws).
    // AUTH HEADER (2026-09-16): RR-01-intake's webhook auth rejects requests without
    // X-Rescue-Secret (observed live: the CC was the top unauthenticated caller at a 5-min
    // cadence, every POST ending at 'Respond - Unauthorized'). The secret is read from the
    // env var the fleet propagator already provisions (fleet-heartbeat/scripts/
    // propagate-rescue-webhook.sh) and is never logged or hardcoded. When it is unset the
    // POST still fires (best-effort contract) and the receiver rejects it fail-closed.
    const rescueSecret = process.env.RESCUE_RANGERS_WEBHOOK_SECRET || '';
    // RRX-017: one identifier per alert per 15-minute window, so a retry or a
    // second process sending the same alert cannot open a second ticket.
    const requestId = `cc-${createHash('sha1')
      .update(`${identity.boxId} ${meta?.agent ?? ''} ${message} ${Math.floor(Date.now() / DEDUP_TTL_MS)}`)
      .digest('hex')}`;
    void fetch(webhookUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(rescueSecret ? { 'X-Rescue-Secret': rescueSecret } : {}),
      },
      body: JSON.stringify({
        action: meta?.action ?? 'escalate',
        request_id: requestId,
        // `agent` is kept for backward compatibility with the existing receiver;
        // `agentName` is the canonical field name in the fleet payload schema.
        agent: meta?.agent ?? 'command-center',
        agentName: meta?.agent ?? 'command-center',
        clientName: identity.clientName,
        boxName: identity.boxName,
        boxType: identity.boxType,
        boxId: identity.boxId,
        person: 'operator',
        openclawVersion: 'n/a',
        problem: message,
        alreadyTried: 'n/a (automated Command Center alert)',
        returnTo: 'none',
        message,
      }),
    })
      .then((res) => {
        // RRX-017: a refused alert leaves a durable record. It used to vanish.
        if (!res.ok) {
          recordUndeliverable('rescue_rangers_post_refused', `HTTP ${res.status}: ${message}`);
        }
      })
      .catch((err) => {
        recordUndeliverable('rescue_rangers_post_failed', `${(err as Error).message}: ${message}`);
      });
    dispatched = true;
  }

  // ── RUNG 2: the OPERATOR's Telegram (MSG-07). ─────────────────────────────
  // This is what un-mutes the operator's own box. `resolveOperatorChatId()` runs
  // every candidate through the INVERSE guard, so the target here is ALWAYS a
  // known operator id and NEVER a client's — a SYSTEM alert cannot become client
  // spam even in principle. Gateway-only (`openclaw message send`), never a
  // direct call to api.telegram.org.
  //
  // SAFETY-03: this rung now passes through DEDUP + a TOKEN BUCKET. It previously
  // had neither, so a retry loop or a sweep job could fire an unbounded number of
  // real DMs at the operator's phone.
  // The operator never opened a chat with a client's bot, so a Telegram send to
  // him fails ("chat not found": 364 dropped alerts on one box). Wherever the
  // operator alert webhook the fleet roll uses is configured, it is the operator
  // lane -- including a box whose owner is another operator: that box's
  // Telegram would reach its owner, not the fleet operator. Telegram to the
  // operator is only for a box with no webhook at all.
  // ── 2026-10-02 OPERATOR-RELAY MUTE (SPAM-FIX): a CLIENT box with the
  // fleet gate configured NEVER posts notifySystem() chatter to the
  // fleet-standing-operator-alert webhook. Until today rung 2 forwarded
  // EVERY SYSTEM alert — board-hygiene holds, QC starvation, persona
  // sweeps, stop-cards, dispatch failures — one Telegram DM per box per
  // minute at fleet scale (the "boards boards boards" flood, 2026-10-02).
  // The relay is the fleet ROLL stream only (fleet_notify.py posts there
  // itself). Board chatter stays on the box: rung 3's durable record.
  // A box WITHOUT the fleet gate keeps the legacy Telegram fallback so a
  // genuinely stranded box still pages the operator. The operator's own
  // box keeps its v7.6.84 webhook lane. Rescue (rung 1) untouched.
  const hasFleetGate = Boolean(process.env.FLEET_OPERATOR_ALERT_URL) || Boolean(process.env.FLEET_STANDING_GATE_URL) || Boolean(configEnvVar('FLEET_OPERATOR_ALERT_URL')) || Boolean(configEnvVar('FLEET_STANDING_GATE_URL'));
  const alert = operatorIsOwnerBox() ? operatorAlertTarget() : null;
  if (alert) {
    const kind = meta?.action ?? 'system_alert';
    const verdict = admitOperatorSend(kind, message);
    if (verdict.admit) {
      const text = verdict.suffix ? `${message}${verdict.suffix}` : message;
      if (!isTestEnvironment() || process.env.OWNER_NOTIFY_ALLOW_SEND_IN_TEST === '1') {
        const identity = resolveBoxIdentity(configEnvVar);
        void fetch(alert.url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', [alert.header]: alert.secret },
          body: JSON.stringify({ text: legacyMarkdownEscape(`[${identity.clientName} (${identity.boxName})] ${text}`).slice(0, 4090) }),
        }).catch((err) => {
          console.warn('[notify] notifySystem: operator alert webhook POST failed: %s', (err as Error).message);
        });
        dispatched = true;
      }
    } else {
      recordSuppressed('system_alert', verdict.reason ?? 'suppressed', message);
      dispatched = true;
    }
  }
  // Telegram to the operator: his OWN box only (2026-10-02 spam-fix — a
  // client box whose allowFrom lists an operator id used to DM the
  // operator every board alert straight through its bot; now client
  // boxes never resolve a Telegram operator target at all).
  const operatorChatId = operatorIsOwnerBox() || !hasFleetGate ? (alert ? null : resolveOperatorChatId()) : null;
  if (operatorChatId) {
    const kind = meta?.action ?? 'system_alert';
    const verdict = admitOperatorSend(kind, message);
    if (verdict.admit) {
      const text = verdict.suffix ? `${message}${verdict.suffix}` : message;
      if (notifyTelegram({ chatId: operatorChatId, message: text })) dispatched = true;
    } else {
      // Deliberately COLLAPSED — not undeliverable. The full content still hits
      // disk, so throttling can never become data loss.
      recordSuppressed('system_alert', verdict.reason ?? 'suppressed', message);
      dispatched = true;
    }
  }

  // ── RUNG 3: the durable record. ALWAYS, when nothing above got through. ────
  // A SYSTEM alert must never evaporate. The old code hit a `console.warn` and
  // dropped it; that is how 501 notifications disappeared without a trace.
  if (!dispatched) {
    recordUndeliverable('system_alert', message);
  }
  return dispatched;
}

/**
 * Audience-gated notification (SWEEP-06 / MOVE-IN-SILENCE).
 *
 *   - 'OWNER'  → the client's own Telegram (their board is theirs to see).
 *   - 'SYSTEM' → the OPERATOR only, via notifySystem() (single source): routed
 *                to RESCUE_RANGERS_WEBHOOK_URL, or logged + dropped when unset.
 *                It is NEVER sent to the client Telegram.
 *
 * A dispatch-failure / block / stuck-agent alert is a SYSTEM (operator) concern:
 * callers such as `recordDispatchFailure` and the stuck-in-progress sweep pass
 * 'SYSTEM' so those alerts can never spam a client Telegram. Only a genuine
 * owner-facing message passes 'OWNER'.
 *
 * Reconciliation note (integrator): L2 introduced this audience wrapper and L9
 * introduced notifySystem(); the SYSTEM branch now delegates to notifySystem()
 * so there is exactly ONE Rescue Rangers webhook code path.
 *
 * Best-effort: never throws. Returns true when a notification was dispatched.
 */
export async function notifyByAudience(opts: {
  audience: NotifyAudience;
  message: string;
}): Promise<boolean> {
  if (opts.audience === 'OWNER') {
    return notifyOwner(opts.message);
  }
  // SYSTEM: single source of truth — operator channel only, never the client.
  return notifySystem(opts.message);
}
