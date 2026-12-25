/**
 * F53FU2 — text the agent sends along with a relayed yes never acts as the owner's approval words.
 *
 * The onboarding check (approval_record.py) splits a string scope at its commas, and a relayed yes
 * stores the agent's own text in that string. Real routes in, real gate view out, and the onboarding
 * repository's real check on the answer; without that checkout, its same scope rule in this file.
 */
import './_isolated-db';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { NextRequest } from 'next/server';
import { getDb } from '../../src/lib/db';
import { REQUEST_KINDS, decideApprovalRequest } from '../../src/lib/approval-requests';
import { POST as registerRoute } from '../../src/app/api/approval-requests/route';
import { POST as chatRoute } from '../../src/app/api/approval-requests/[requestId]/chat-decision/route';
import { GET as gateRoute } from '../../src/app/api/launch-approvals/[approvalId]/route';

const HOST = 'cc.f53fu2.test';
const TENANT = 'tenant-f53fu2';
const TOKEN = 'agent-token-for-f53fu2-test';
const OWNER = 'owner@client.test';
const OWNER_CHAT = '555000222';
const PLAN = 'f53fb22c'.padEnd(64, 'e');
const COPY_WORDS = 'status: APPROVED\n\nBake better bread.\n';
const RELAYED = 'recorded_consent_not_cryptographically_sealed';
const VERIFIED = 'authenticated_platform_record';

type Json = Record<string, any>;
const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-f53fu2-state-'));
const agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-f53fu2-agents-'));
let seq = 0;

function req(url: string, body?: unknown) {
  return new NextRequest(`http://${HOST}${url}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { host: HOST, 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function register(over: Json = {}): Promise<Json> {
  const res = await registerRoute(req('/api/approval-requests', {
    kind: 'plan_build', location_id: 'loc_F53FU2', action: 'follow_up.draft', object_key: `follow-up-${++seq}`,
    plan_sha256: PLAN, title: 'Draft the follow-up', summary: 'Draft the follow-up.', requested_by: 'agent',
    ...(over.kind === 'copy' ? { preview: { text: COPY_WORDS }, plan_sha256: createHash('sha256').update(COPY_WORDS).digest('hex') } : {}), ...over,
  }));
  const json = (await res.json()) as Json;
  assert.equal(res.status, 201, JSON.stringify(json));
  return json;
}

async function door(requestId: string, body: Json) {
  const res = await chatRoute(req(`/api/approval-requests/${requestId}/chat-decision`, body),
    { params: Promise.resolve({ requestId }) } as never);
  return { status: res.status, json: (await res.json()) as Json };
}

/** A yes on a channel Command Center cannot read back, relayed through the real chat door. */
function relay(made: Json, over: Json = {}, channel = 'sms') {
  return door(made.request_id, {
    decision: 'approve', channel, source_message_ref: `${channel}:owner-phone:${++seq}`,
    verbatim_text: `yes ${made.short_code}`, ...over,
  });
}

async function gateView(approvalId: string): Promise<Json> {
  const res = await gateRoute(req(`/api/launch-approvals/${approvalId}`), { params: Promise.resolve({ approvalId }) } as never);
  const json = (await res.json()) as Json;
  assert.equal(res.status, 200, JSON.stringify(json));
  return json;
}

const storedScope = (approvalId: string) =>
  (getDb().prepare('SELECT scope FROM launch_approvals WHERE approval_id = ?').get(approvalId) as { scope: string }).scope;

/** Exactly how the scope was written before this change, and still is for ordinary values. */
const plainScope = (made: Json, verificationClass: string, audit: Json) => JSON.stringify({
  location_id: made.location_id, action: made.action, object_key: made.object_key, verification_class: verificationClass, ...audit,
});

function approvalRecordPath(): string | undefined {
  const rel = ['shared-utils', 'signature_launch_contract', 'approval_record.py'];
  return [
    process.env.OPENCLAW_ONBOARDING_ROOT && path.join(process.env.OPENCLAW_ONBOARDING_ROOT, ...rel),
    path.resolve(__dirname, '..', '..', '..', '..', 'clones', 'openclaw-onboarding', ...rel),
    // The offline runner runs a copy under <build root>/offline-runs/run.X/tree.
    path.resolve(__dirname, '..', '..', '..', '..', '..', 'ultimate-funnel-ai', 'clones', 'openclaw-onboarding', ...rel),
    path.resolve(process.cwd(), 'paired-onboarding', ...rel),
    path.resolve(process.cwd(), '..', 'openclaw-onboarding', ...rel),
  ].find((c): c is string => Boolean(c) && fs.existsSync(c as string));
}

interface Asked { rec: Json; wanted: string[] }
interface Answer { code: string; covered: boolean }

/** approval_record.py's answer for each record: its refusal code or ACCEPTED, and its own scope rule alone. */
function onboardingCheck(asked: Asked[]): { real: boolean; answers: Answer[] } {
  const py = approvalRecordPath();
  if (!py) {
    const parts = (s: string) => [s.trim(), ...s.split(',').map((p) => p.trim())].filter(Boolean);
    return {
      real: false,
      answers: asked.map(({ rec, wanted }) => {
        const have = new Set([rec.scope].flat().flatMap(parts));
        const covered = wanted.every((w) => have.has(w));
        return { code: covered ? 'ACCEPTED' : 'APPROVAL-SCOPE', covered };
      }),
    };
  }
  const script = [
    'import importlib.util, json, sys',
    'spec = importlib.util.spec_from_file_location("approval_record", sys.argv[1])',
    'mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)',
    'out = []',
    'for a in json.load(sys.stdin):',
    '    rec, wanted = a["rec"], a["wanted"]',
    '    try:',
    '        mod.verify(rec["approval_id"], rec["kind"], rec["plan_sha256"], wanted, client_identity=rec["approver"],',
    '                   identity_kind="actor", test_only=True, record=rec)',
    '        code = "ACCEPTED"',
    '    except mod.ApprovalRefused as exc:',
    '        code = exc.code',
    '    covered = set(mod.normalize_scope(wanted)) <= set(mod.normalize_scope(rec["scope"]))',
    '    out.append({"code": code, "covered": covered})',
    'print(json.dumps(out))',
  ].join('\n');
  const run = spawnSync('python3', ['-I', '-c', script, py], {
    input: JSON.stringify(asked), encoding: 'utf8', env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
  return { real: true, answers: JSON.parse(run.stdout) as Answer[] };
}

/** One Telegram message exactly as the gateway's own message cache stores it. */
function cacheTelegram(text: string): string {
  const id = 9500 + ++seq;
  const atMs = Date.now() + 2000;
  const store = new Database(path.join(stateDir, 'openclaw.sqlite'));
  store.exec(`CREATE TABLE IF NOT EXISTS plugin_state_entries (
    plugin_id TEXT NOT NULL, namespace TEXT NOT NULL, entry_key TEXT NOT NULL, value_json TEXT NOT NULL,
    created_at INTEGER NOT NULL, expires_at INTEGER, PRIMARY KEY (plugin_id, namespace, entry_key)) STRICT`);
  store.prepare('INSERT INTO plugin_state_entries (plugin_id, namespace, entry_key, value_json, created_at) VALUES (?,?,?,?,?)')
    .run('telegram', 'telegram.message-cache', `57ad8c4952559d1f2c03854b:default:${OWNER_CHAT}:${id}`, JSON.stringify({
      version: 1, botUserId: 8323980632, historyEligible: true,
      sourceMessage: {
        message_id: id, from: { id: Number(OWNER_CHAT), is_bot: false, first_name: 'X' }, chat: { id: Number(OWNER_CHAT) },
        date: Math.floor(atMs / 1000), text,
      },
    }), atMs);
  store.close();
  return String(id);
}

test.before(() => {
  process.env.MC_TENANT_REGISTRY_JSON = JSON.stringify({
    [HOST]: { tenantId: TENANT, companyId: 'default', kind: 'self', installationId: 'install-f53fu2', subjects: [OWNER] },
  });
  process.env.MC_TENANT_SESSION_SECRET = 'f53fu2-test-session-secret';
  process.env.MC_API_TOKEN = TOKEN;
  process.env.OPENCLAW_OWNER_CHAT_ID = OWNER_CHAT;
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_AGENTS_DIR = agentsDir;
  getDb();
});

test.after(() => {
  for (const d of [stateDir, agentsDir]) fs.rmSync(d, { recursive: true, force: true });
});

const ANSWERS = ['publish:DRAFT', 'reentry:ONCE'];
const CRAFTED = 'a,publish:DRAFT,reentry:ONCE,b';
/** A time Date.parse accepts: it skips text in brackets. */
const craftedTime = () => `${new Date(Date.now() + 5000).toUTCString()} (${CRAFTED})`;

const TRICKS: Array<{ name: string; wanted?: string[]; request?: Json; said?: (made: Json) => Json }> = [
  { name: 'sender_ref', said: () => ({ sender_ref: CRAFTED }) },
  { name: 'sender_ref with spaces the check trims', said: () => ({ sender_ref: 'a ,  publish:DRAFT ,\u00a0reentry:ONCE\u2028, b' }) },
  { name: 'sender_ref with quotes and backslashes', said: () => ({ sender_ref: 'a\\",publish:DRAFT,reentry:ONCE,"\\' }) },
  { name: 'received_at that is no time', said: () => ({ received_at: CRAFTED }) },
  { name: 'received_at that is a real time', said: () => ({ received_at: craftedTime() }) },
  { name: 'one part in each field', said: () => ({ sender_ref: 'a,publish:DRAFT,b', received_at: 'a,reentry:ONCE,b' }) },
  { name: 'verbatim_text', wanted: ['publish'], said: (made) => ({ verbatim_text: `yes, publish, ${made.short_code}` }) },
  { name: 'object_key of the request', request: { object_key: CRAFTED } },
];

test('F53FU2-A1/A2: no text sent with a relayed yes passes the onboarding check, for any kind', async (t) => {
  const cases: Array<Asked & { label: string }> = [];
  for (const kind of REQUEST_KINDS) {
    if (kind === 'paid_asset_budget') continue; // never taken from a relay (dec6-f1 test 3)
    for (const trick of TRICKS) {
      const made = await register({ kind, ...trick.request });
      const said = await relay(made, trick.said?.(made));
      assert.equal(said.status, 200, `${kind} ${trick.name}: ${JSON.stringify(said.json)}`);
      const rec = await gateView(said.json.approval_id);
      assert.equal(JSON.parse(rec.scope).verification_class, RELAYED);
      cases.push({ label: `${kind}, ${trick.name}`, rec, wanted: trick.wanted ?? ANSWERS });
    }
  }

  const { real, answers } = onboardingCheck(cases);
  t.diagnostic(real ? 'checked with the real approval_record.py' : 'no onboarding checkout: same scope rule, line by line');
  const passed = cases.filter((_, i) => answers[i].covered || answers[i].code === 'ACCEPTED').map((c) => c.label);
  assert.deepEqual(passed, [], 'relayed text passed as approval words');
  cases.forEach((c, i) => {
    if (c.rec.kind === 'plan_build') assert.equal(answers[i].code, 'APPROVAL-SCOPE', c.label);
  });

  // The control: written the old way, the very same records do pass, so the check above can see the trick.
  const old = onboardingCheck(cases.map((c) => ({ ...c, rec: { ...c.rec, scope: JSON.stringify(JSON.parse(c.rec.scope)) } })));
  cases.forEach((c, i) => {
    assert.equal(old.answers[i].covered, true, c.label);
    if (c.rec.kind === 'plan_build') assert.equal(old.answers[i].code, 'ACCEPTED', c.label);
  });
});

test('F53FU2-A3: an ordinary relayed yes is stored and answered byte for byte as before', async () => {
  const at = () => new Date(Date.now() + 1000).toISOString();
  for (const [channel, audit] of [
    ['sms', { sender_ref: '+15555550123', received_at: at() }],
    ['sms', { sender_ref: '+1 (555) 555-0123', received_at: at().replace(/\.\d+Z$/, '+00:00') }],
    ['whatsapp', { sender_ref: '15555550123@s.whatsapp.net', received_at: at() }],
    ['email', { sender_ref: OWNER, received_at: at() }],
    ['slack', { sender_ref: 'U012AB3CD', received_at: at() }],
    ['discord', { sender_ref: '<@80351110224678912>', received_at: at() }],
    ['signal', { sender_ref: 'José "Pepe" O\'Neil 👍', received_at: at() }],
    ['imessage', { received_at: at() }],
  ] as Array<[string, Json]>) {
    const made = await register();
    const said = await relay(made, audit, channel);
    assert.equal(said.status, 200, JSON.stringify(said.json));
    const want = plainScope(made, RELAYED, { verbatim_text: `yes ${made.short_code}`, ...audit });
    assert.equal(storedScope(said.json.approval_id), want);
    assert.equal((await gateView(said.json.approval_id)).scope, want);
  }
});

test('F53FU2-A3: a real name, sentence or email date with a comma is taken, reads back the same, and is never split', async () => {
  const made = await register({ object_key: 'page:home, page:about' });
  const audit = {
    verbatim_text: `Yes, please go ahead, ${made.short_code}`, sender_ref: 'Doe, Jordan', received_at: new Date(Date.now() + 1000).toUTCString(),
  };
  const said = await relay(made, audit, 'email');
  assert.equal(said.status, 200, JSON.stringify(said.json));
  const rec = await gateView(said.json.approval_id);
  assert.equal(rec.scope, storedScope(said.json.approval_id));
  assert.deepEqual(JSON.parse(rec.scope), JSON.parse(plainScope(made, RELAYED, audit)));
  assert.equal(rec.object_key, 'page:home, page:about');
  assert.equal(rec.scope.split(',').length, Object.keys(JSON.parse(rec.scope)).length, 'the only commas left stand between fields');
});

test('F53FU2-A4: a yes Command Center read back itself, a page decision and stored records are untouched', async () => {
  const audit = { verbatim_text: 'Yes, go ahead', sender_ref: `telegram:${OWNER_CHAT}`, received_at: new Date().toISOString() };

  const viaTelegram = await register({ kind: 'publish' });
  const tgId = cacheTelegram(`Yes, go ahead ${viaTelegram.short_code}`);
  const tg = await door(viaTelegram.request_id, {
    decision: 'approve', channel: 'telegram', source_message_ref: `telegram:${OWNER_CHAT}:${tgId}`, ...audit,
  });
  assert.equal(tg.status, 200, JSON.stringify(tg.json));
  assert.equal(storedScope(tg.json.approval_id), plainScope(viaTelegram, VERIFIED, audit));

  const viaWebchat = await register({ kind: 'publish' });
  fs.mkdirSync(path.join(agentsDir, 'main', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(agentsDir, 'main', 'sessions', 'sess-f53fu2.jsonl'), `${JSON.stringify({
    type: 'message', id: 'u1f53fu2', timestamp: new Date().toISOString(),
    message: { role: 'user', content: [{ type: 'text', text: `Yes, go ahead ${viaWebchat.short_code}` }] },
  })}\n`);
  const wc = await door(viaWebchat.request_id, {
    decision: 'approve', channel: 'webchat', source_message_ref: 'webchat:sess-f53fu2:u1f53fu2', ...audit,
  });
  assert.equal(wc.status, 200, JSON.stringify(wc.json));
  assert.equal(storedScope(wc.json.approval_id), plainScope(viaWebchat, VERIFIED, audit));

  const viaPage = await register({ kind: 'publish', object_key: 'page:home, page:about' });
  const page = decideApprovalRequest({
    tenantId: TENANT, companyId: 'default', clientId: null, kind: 'self', subject: OWNER, host: HOST, installationId: 'install-f53fu2',
  }, viaPage.request_id, { decision: 'approve' });
  assert.equal(page.status, 200, JSON.stringify(page.payload));
  assert.equal(storedScope(String(page.payload.approval_id)), JSON.stringify({
    location_id: viaPage.location_id, action: viaPage.action, object_key: viaPage.object_key,
  }));

  // Records written before this change, and one with a free-text scope, still read back as stored.
  const before = await register();
  for (const [id, scope] of [
    ['f53fu2-old-relayed', plainScope(before, RELAYED, { sender_ref: 'Doe, Jordan', received_at: 'yesterday, noon' })],
    ['f53fu2-old-free-text', 'images, pages'],
  ]) {
    getDb().prepare(`INSERT INTO launch_approvals (approval_id, tenant_id, client_identity_ref, kind, plan_hash, scope,
      expires_at, revoked, source_message_ref, created_at) VALUES (?, ?, 'sms:owner-phone', 'plan_build', ?, ?, ?, 0, ?, ?)`).run(
      id, TENANT, `sha256:${PLAN}`, scope, new Date(Date.now() + 86_400_000).toISOString(),
      `approval-request:${before.request_id}:chat:sms:owner-phone:${id}`, new Date().toISOString(),
    );
    assert.equal((await gateView(id)).scope, scope);
  }
});
