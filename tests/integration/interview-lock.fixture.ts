/**
 * Fixture + fixed config for the interview-mode shell-lock E2E (WG-6 / WG-10c).
 *
 * The command-center half of the lock proof stands up a REAL Next server (dev)
 * or prebuilt production server and drives the actual Edge middleware + the sanctioned
 * Node cookie-setter (refreshInterviewGate) end-to-end. Determinism comes from
 * seeding interview state into a THROWAWAY fixture workspace under
 * test-results/ — never the operator's canonical files and never ~/.openclaw.
 *
 * SAFETY (WG-6): every path here resolves INSIDE the repo checkout
 * (test-results/interview-lock/…). The spawned server's OPENCLAW_WORKSPACE_ROOT
 * is pointed at that fixture so the app seam (readBuildState → buildStatePath →
 * resolveWorkspaceDir) reads the fixture build-state, not the live workspace.
 * Answer-save prerequisites use only the local no-op Skill-23 fixture scripts
 * below. No receipt/output path reaches ~/.openclaw or a client installation.
 *
 * Shared by playwright.interview-lock.config.ts (webServer env + globalSetup)
 * and interview-lock.spec.ts (flip the fixture build-state between phases).
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import Database from 'better-sqlite3';

/** Playwright is always invoked from the repo root (config lives there). */
const REPO_ROOT = process.cwd();

/** Throwaway artifacts live under test-results so a run never touches the
 *  canonical operator files or ~/.openclaw (WG-6). */
export const E2E_OUT_DIR = path.join(REPO_ROOT, 'test-results', 'interview-lock');
export const WORKSPACE_DIR = path.join(E2E_OUT_DIR, 'workspace');
/** The canonical build-state file, but INSIDE the fixture workspace. */
export const BUILD_STATE_PATH = path.join(WORKSPACE_DIR, '.workforce-build-state.json');
/** Isolated DB so the server never writes over a real mission-control.db. */
export const DB_PATH = path.join(E2E_OUT_DIR, 'mission-control.e2e.db');

/** Fixed secret so the Node setter (signInterviewToken) and the Edge verifier
 *  (verifyInterviewToken) agree inside the spawned server. Test-only. */
export const COOKIE_SECRET = 'interview-lock-e2e-secret-not-for-production';

/** The Edge-readable gate cookie the middleware verifies (mirrors
 *  INTERVIEW_COOKIE_NAME in src/lib/interview/gate-cookie.ts). */
export const INTERVIEW_COOKIE_NAME = 'mc_interview_complete';
/** The latch cookie the middleware checks as fallback (U010). */
export const LATCH_COOKIE_NAME = 'mc_interview_gate_latch';

/**
 * U010: forge a token the same way signInterviewToken signs — HMAC-SHA256 over
 * base64url(payload). This mirrors the gate-cookie signing path using Node
 * crypto (Buffer + createHmac) so we can produce authentic-looking complete and
 * forged tokens without importing the WebCrypto-based gate-cookie module.
 */
function signForgePayload(complete: boolean, ttlSeconds: number): string {
  const payload = JSON.stringify({
    complete,
    scope:'interview-lock-tenant:interview-lock-install:127.0.0.1',
    exp: Math.floor(Date.now() / 1000) + ttlSeconds,
  });
  const b64 = Buffer.from(payload, 'utf-8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const sig = crypto
    .createHmac('sha256', COOKIE_SECRET)
    .update(b64)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `${b64}.${sig}`;
}

/**
 * Produce a validly-signed "complete" cookie value with a 30-day TTL.
 * Used by tests that want to prime the browser with a valid, pre-signed cookie
 * without going through the sanctioned setter (so they can exercise the
 * middleware's verification path directly).
 */
export function forgeCompleteCookie(): string {
  return signForgePayload(true, 60 * 60 * 24 * 30);
}

/**
 * Produce a validly-signed but EXPIRED "complete" cookie value.
 * The signature and scope are genuine, but the grant is expired. It must not
 * unlock a fixture whose current canonical interview is incomplete.
 */
export function forgeExpiredCompleteCookie(): string {
  return signForgePayload(true, -3600);
}

/**
 * Produce a FORGED cookie value — it claims `complete:true` but has the wrong
 * HMAC (signed with 'wrong-secret' instead of COOKIE_SECRET). The middleware
 * must reject it and 302 to /interview.
 */
export function forgeForgedCookie(): string {
  const payload = JSON.stringify({
    complete: true,
    exp: Math.floor(Date.now() / 1000) + 60 * 60 * 24 * 30,
  });
  const b64 = Buffer.from(payload, 'utf-8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  const sig = crypto
    .createHmac('sha256', 'wrong-secret')
    .update(b64)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
  return `${b64}.${sig}`;
}

/** Dedicated port + base URL so this suite never collides with the port-4000
 *  smoke server. Override with INTERVIEW_LOCK_PORT if 4123 is taken in CI. */
export const PORT = Number(process.env.INTERVIEW_LOCK_PORT || 4123);
export const PRODUCTION_MODE = process.env.INTERVIEW_LOCK_PRODUCTION === '1';
export const BASE_URL = `${PRODUCTION_MODE ? 'https' : 'http'}://127.0.0.1:${PORT}`;

/**
 * Env handed to the webServer child. Points BOTH state-resolution surfaces at the
 * fixture and pins the cookie secret. Development mode serves HTTP. The opt-in
 * production runner serves loopback HTTPS with real Secure cookies and directs
 * internal canonical-state checks to its separate HTTP application port.
 *
 * ZERO_HUMAN_COMPANY_DIR pins the departments.json resolution (migrations.ts
 * resolveDepartmentsConfigPath priority 1) at the FIXTURE company dir so the
 * standard-ready case's /preview read + boot auto-seed see the fixture's
 * chosen-departments artifact — never the operator's live company build.
 */
export function serverEnv(): Record<string, string> {
  ensureWorkspace();
  writeDepartmentsJson();
  writeBuildState(false);
  // Preseed an unpaired throwaway identity so client construction cannot copy
  // the operator's legacy device key into this isolated fixture.
  const identityDir=path.join(E2E_OUT_DIR,'identity');
  fs.mkdirSync(identityDir,{recursive:true});
  const pair=crypto.generateKeyPairSync('ed25519');
  fs.writeFileSync(path.join(identityDir,'device.json'),JSON.stringify({version:1,deviceId:'unpaired-interview-fixture',publicKeyPem:pair.publicKey.export({type:'spki',format:'pem'}).toString(),privateKeyPem:pair.privateKey.export({type:'pkcs8',format:'pem'}).toString(),createdAtMs:Date.now()}),{mode:0o600});
  // Local prerequisites for the actual invitation endpoint; no provider is called.
  const runtimeRoot=path.join(E2E_OUT_DIR,'openclaw');
  const agentDir=path.join(runtimeRoot,'agents','main','agent');
  const scripts=path.join(E2E_OUT_DIR,'interview-scripts');
  fs.mkdirSync(agentDir,{recursive:true});fs.mkdirSync(scripts,{recursive:true});
  fs.writeFileSync(path.join(runtimeRoot,'openclaw.json'),JSON.stringify({agents:{entries:{main:{workspace:WORKSPACE_DIR,agentDir,model:{primary:'fixture/no-provider'}}}}}));
  for(const script of ['update-interview-state.sh','record-dept-decision.sh']) fs.writeFileSync(path.join(scripts,script),'#!/bin/sh\nexit 0\n',{mode:0o700});
  // Fresh gate state every suite launch: the stub remembers answered ids and a
  // stale gate-state from an earlier run would stop the fixture asking the
  // first question, which breaks every serial test that assumes a fresh deck.
  for (const stale of ['gate-state.json', 'interview-known.json']) {
    try { fs.rmSync(path.join(WORKSPACE_DIR, 'company-discovery', stale), { force: true }); } catch {}
  }
  fs.writeFileSync(path.join(scripts,'list-canonical-departments.py'),`import json\nprint(json.dumps({"mandatory":[],"optional":[],"conditional":[]}))\n`);
  // Step gate (BU-13/BU-14): this suite drives the gate-backed page, so the gate
  // must exist. The stub keeps the real contract for the two questions the draft
  // test exercises, reading the vendored registry for wording.
  fs.writeFileSync(path.join(scripts,'interview_gate.py'), fs.readFileSync(path.join(REPO_ROOT,'tests','integration','interview-gate-stub.py'), 'utf8'), {mode:0o700});
  const interviewDir = path.join(path.dirname(scripts), 'interview');
  fs.mkdirSync(interviewDir, { recursive: true });
  fs.copyFileSync(path.join(REPO_ROOT, 'src', 'lib', 'interview-questions.v2.json'), path.join(interviewDir, 'questions.v2.json'));
  return {
    ...Object.fromEntries(['KIE_API_KEY','KIEAI_API_KEY','KIE_AI_API_KEY','OPENAI_API_KEY','FAL_KEY','FAL_API_KEY','FAL_AI_API_KEY','GEMINI_API_KEY','GOOGLE_API_KEY','FISH_AUDIO_API_KEY','ELEVENLABS_API_KEY','REPLICATE_API_TOKEN','REPLICATE_API_KEY','LUMA_API_KEY','LUMAAI_API_KEY','STABILITY_API_KEY','STABILITY_AI_API_KEY','RUNWAY_API_KEY','RUNWAYML_API_SECRET'].map(key=>[key,'isolated-browser-fixture-no-provider-access'])),
    OPENCLAW_WORKSPACE_ROOT: WORKSPACE_DIR,
    OPENCLAW_ROOT: path.join(E2E_OUT_DIR,'openclaw'),
    BCC_DEVICE_IDENTITY_DIR: path.join(E2E_OUT_DIR,'identity'),
    OPENCLAW_SKILL23_SCRIPTS: scripts,
    OPENCLAW_GATEWAY_URL: 'ws://127.0.0.1:9',
    OPENCLAW_GATEWAY_TOKEN: '',
    OPENCLAW_CLI_BIN: '/usr/bin/false',
    OWNER_NOTIFY_TELEGRAM_DISABLED: '1',
    DISABLE_CRON: '1',
    DISABLE_REGISTRY_BOOT_SEED: '1',
    DISABLE_BRIDGE_BOOTSTRAP: '1',
    DISABLE_AGENT_SYNC: '1',
    MC_API_TOKEN: 'interview-lock-machine-token',
    MC_TENANT_PUBLIC_URL: BASE_URL,
    MC_TENANT_SESSION_SECRET: COOKIE_SECRET,
    MC_COMPANY_ID: 'default',
    MC_PERSONA_COMPANY_CONTEXTS_JSON: JSON.stringify({default:{companyRoot:COMPANY_DIR,companyConfig:path.join(COMPANY_DIR,'company-config.json'),companySlug:'fixture-company',personaCatalog:path.join(COMPANY_DIR,'catalog.json')}}),
    MC_INSTALLATION_ID: 'interview-lock-install',
    MC_TENANT_REGISTRY_JSON: JSON.stringify({'127.0.0.1':{kind:'self',tenantId:'interview-lock-tenant',companyId:'default',installationId:'interview-lock-install',issuer:'https://interview-lock-access.example',audience:'interview-lock-audience',subjects:['owner:interview-lock']}}),
    REQUIRE_CF_ACCESS: 'false',
    CC_PORT: String(PORT),
    MC_INTERVIEW_COOKIE_SECRET: COOKIE_SECRET,
    DATABASE_PATH: DB_PATH,
    // Test isolation: seed the throwaway DB only from the tracked example
    // template (partial-config), never the checkout's branded config. Without
    // it, T3's mirrored draft name brands the fixture company and breaks
    // foundation board reconciliation.
    CC_TEST_FIXTURE_ROOT: E2E_OUT_DIR,
    ZERO_HUMAN_COMPANY_DIR: COMPANY_DIR,
    PORT: String(PORT),
    NEXT_DIST_DIR: ".next-interview-lock",
  };
}

/** Create the fixture workspace dir (idempotent). */
export function ensureWorkspace(): void {
  fs.mkdirSync(WORKSPACE_DIR, { recursive: true });
}

/* ────────────────── Standard-first fixture additions (PHASE 6b) ─────────────
 * AI Workforce standard-first redesign (master plan section 4.2): a box can now
 * be standard-prebuilt — the canonical floor materialized from the role library,
 * the chosen artifact written, the board seeded — WHILE the interview is still
 * incomplete. The shell lock must treat that third state exactly like incomplete:
 * everything stays 302 → /interview except the exemptions (plus the new
 * read-only /preview surface). The helpers below seed exactly that state. */

/** Throwaway company dir — the fixture's ZERO_HUMAN_COMPANY_DIR (the
 *  `company_dir` of the join contract: chosen artifact lives here). */
export const COMPANY_DIR = path.join(E2E_OUT_DIR, 'company');
/** The chosen-departments artifact the prebuild driver writes. */
export const DEPARTMENTS_JSON_PATH = path.join(COMPANY_DIR, 'departments.json');

/** A SMALL distinct department set for the standard-ready case (three entries,
 *  never 29 — the test must never depend on a hardcoded floor count). Deliberate
 *  sentinel names so a render assertion can prove the preview page read THIS
 *  fixture artifact and not some demo/template departments.json. */
export const STANDARD_READY_DEPTS = [
  { id: 'alpha-preview-dept', name: 'Alpha Preview Dept', emoji: '🧪' },
  { id: 'beta-preview-dept', name: 'Beta Preview Dept', emoji: '🧬' },
  { id: 'gamma-preview-dept', name: 'Gamma Preview Dept', emoji: '🧭' },
];

/** Create the fixture company dir (idempotent). */
export function ensureCompanyDir(): void {
  fs.mkdirSync(COMPANY_DIR, { recursive: true });
}

/** Seed the chosen-departments artifact the standard prebuild writes into
 *  company_dir/departments.json (the canonical array-of-objects shape). */
export function writeDepartmentsJson(): void {
  ensureCompanyDir();
  fs.writeFileSync(path.join(COMPANY_DIR,'company-config.json'),JSON.stringify({companyId:'default',companySlug:'fixture-company'}));
  fs.writeFileSync(path.join(COMPANY_DIR,'catalog.json'),JSON.stringify({personas:[{id:'fixture-canonical'}]}));
  for(const dept of STANDARD_READY_DEPTS) {
    const folder=path.join(COMPANY_DIR,'departments',dept.id);fs.mkdirSync(folder,{recursive:true});
    fs.writeFileSync(path.join(folder,'IDENTITY.md'),`Fixture foundation for ${dept.id}\n`);
  }
  fs.writeFileSync(
    DEPARTMENTS_JSON_PATH,
    `${JSON.stringify(STANDARD_READY_DEPTS, null, 2)}\n`,
    'utf-8',
  );
}

/**
 * Seed the canonical-shaped build-state INTO THE FIXTURE (not the operator's
 * files). This is the sanctioned completion signal the Node setter derives from:
 *   complete=false → interview incomplete  → shell lock HOLDS (302 → /interview)
 *   complete=true  → interviewComplete set  → refreshInterviewGate mints a
 *                    "complete" cookie and the dashboard UNLOCKS.
 * We flip only the two doctrine terminal fields the setter reads
 * (buildCompletedAt / interviewComplete); we never forge the signed cookie.
 */
// #1097 completion evidence is terminal. These E2E cases flip the fixture state
// back to incomplete to simulate a fresh lock scenario, so a false reset must
// also clear the fixture DB's durable evidence rows (production never does this).
function clearCompletionEvidence(): void {
  try {
    if (!fs.existsSync(DB_PATH)) return;
    const db = new Database(DB_PATH);
    db.pragma('busy_timeout = 2000');
    try { db.prepare('DELETE FROM interview_completion_evidence').run(); } catch { /* table absent before migrations */ }
    finally { db.close(); }
  } catch { /* fixture cleanup is best-effort */ }
}

export function writeBuildState(complete: boolean): void {
  ensureWorkspace();
  const state = complete
    ? { interviewComplete: true, interviewCompletedAt: new Date().toISOString() }
    : { interviewComplete: false };
  fs.writeFileSync(BUILD_STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
  if (!complete) clearCompletionEvidence();
}

/**
 * Seed the STANDARD-PREBUILT state block (master plan PHASE 1 shape): the
 * prebuild driver's terminal record — status "done" + standardReadyAt + the
 * prebuilt department ids — alongside `buildType: "standard-first"`. The caller
 * passes the SAME `complete` bit writeBuildState uses so the two terminal
 * fields (interviewComplete / buildCompletedAt) stay consistent in one file.
 *
 * DOCTRINE GUARDED BY THE SPEC: this block MUST NOT unlock the shell. The lock
 * reads interviewComplete/buildCompletedAt only; a present-but-not-complete
 * standardPrebuild block is the exact "standardReady=true + interviewComplete=
 * false" state the PHASE 6b E2E asserts stays LOCKED.
 */
export function writeStandardPrebuildState(complete: boolean): void {
  ensureWorkspace();
  // A ready foundation requires real same-company rows as well as files.
  // The fixture database is already migrated by the test server's health probe.
  const db=new Database(DB_PATH);
  try {
    for(const dept of STANDARD_READY_DEPTS) db.prepare('INSERT OR IGNORE INTO workspaces(id,name,slug,company_id) VALUES(?,?,?,?)').run(`interview-fixture-${dept.id}`,dept.name,dept.id,'default');
  } finally {db.close();}
  const state: Record<string, unknown> = complete
    ? { interviewComplete: true, interviewCompletedAt: new Date().toISOString() }
    : { interviewComplete: false };
  state.buildType = 'standard-first';
  state.companyId = 'default';
  state.buildId = 'interview-lock-build';
  state.standardPrebuild = {
    status: 'done',
    foundationVerification: {version:1,status:'verified',companyId:'default',buildId:'interview-lock-build',workspaceSlugs:STANDARD_READY_DEPTS.map(d=>d.id),artifacts:['departments.json',...STANDARD_READY_DEPTS.map(d=>`departments/${d.id}/IDENTITY.md`)].map(file=>({path:file,sha256:crypto.createHash('sha256').update(fs.readFileSync(path.join(COMPANY_DIR,file))).digest('hex')}))},
    standardReadyAt: new Date().toISOString(),
    floorVersion: 'naming-map-v2.7.0-e2e-fixture',
    prebuiltDepartments: STANDARD_READY_DEPTS.map((d) => d.id),
    agentRegistration: 'deferred',
    source: 'tests/integration/interview-lock.fixture.ts',
  };
  fs.writeFileSync(BUILD_STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
  if (!complete) clearCompletionEvidence();
}

/** Real enrollment/session payload format, signed with the isolated server secret. */
export function signFixtureTenantGrant(purpose:'enrollment'|'session'='session'):string {
  const payload=Buffer.from(JSON.stringify({purpose,companyId:'default',tenantId:'interview-lock-tenant',installationId:'interview-lock-install',host:'127.0.0.1',subject:'owner:fixture',nonce:crypto.randomUUID(),exp:Math.floor(Date.now()/1000)+3600})).toString('base64url');
  return `${payload}.${crypto.createHmac('sha256',COOKIE_SECRET).update(payload).digest('base64url')}`;
}
