/**
 * F-23 (I-37) — an EXISTING Security workspace keeps its routing keywords.
 *
 * Security used to be a floor row with a full keyword set; commit 0022bc69
 * ("engineering in, security out") replaced that row with Engineering, so a
 * box that already had a 'security' workspace lost every keyword and security
 * work fell through to General Task. F-23 restores the keywords and roles as
 * HINT-ONLY enrichment: they live in SUPPLEMENTAL_DEPARTMENT_HINTS, which
 * buildDefaultMap() consults but DEFAULT_DEPARTMENTS never includes — so the
 * 26-department floor, the canonical slug set and every doc figure are
 * unchanged.
 *
 * Real loader, real router, offline (keyword routing only).
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const root = process.env.CC_TEST_FIXTURE_ROOT!;
Object.assign(process.env, {
  OPENCLAW_ROOT: path.join(root, 'openclaw'),
  OPENCLAW_WORKSPACE_ROOT: root,
  WORKSPACE_BASE_PATH: root,
  DISABLE_CRON: '1',
  DISABLE_BRIDGE_BOOTSTRAP: '1',
  OWNER_NOTIFY_TELEGRAM_DISABLED: '1',
  SOP_EMBEDDING_PROVIDER: 'openai',
  OPENAI_API_KEY: '',
  DECISION_ENGINE_MODE: 'off',
});
delete process.env.GOOGLE_API_KEY;
delete process.env.GOOGLE_GENERATIVE_AI_API_KEY;
delete process.env.GEMINI_API_KEY;
delete process.env.DEPARTMENTS_CONFIG_PATH;
const oldFetch = globalThis.fetch;
globalThis.fetch = async () => {
  throw new Error('Security workspace fixture forbids network');
};

let db: typeof import('../../src/lib/db');
let router: typeof import('../../src/lib/routing/department-router');
let config: typeof import('../../src/lib/routing/departments.config');
let supplemental: typeof import('../../src/lib/routing/supplemental-departments');
let slugs: typeof import('../../src/lib/routing/canonical-slug');

test.before(async () => {
  db = await import('../../src/lib/db');
  db.getDb();
  router = await import('../../src/lib/routing/department-router');
  config = await import('../../src/lib/routing/departments.config');
  supplemental = await import('../../src/lib/routing/supplemental-departments');
  slugs = await import('../../src/lib/routing/canonical-slug');
  fs.mkdirSync(path.join(root, 'openclaw', 'agents'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'openclaw', 'openclaw.json'),
    JSON.stringify({ agents: { list: [] } }),
  );
});
test.after(() => {
  globalThis.fetch = oldFetch;
  db?.closeDb();
});

function company(name: string): string {
  const id = `${name}-${randomUUID()}`;
  db.run('INSERT INTO companies(id,name,slug) VALUES(?,?,?)', [id, name, id]);
  return id;
}

/** A department workspace (id = slug, as the seeds create them) with one live worker. */
function department(companyId: string, id: string, name: string): string {
  const worker = `worker-${id}`;
  db.run('INSERT INTO workspaces(id,name,slug,company_id) VALUES(?,?,?,?)', [
    id,
    name,
    id,
    companyId,
  ]);
  db.run(
    'INSERT INTO agents(id,name,role,workspace_id,is_master,status) VALUES(?,?,?,?,0,?)',
    [worker, worker, 'Specialist', id, 'standby'],
  );
  db.run('UPDATE agents SET openclaw_agent_id=? WHERE id=?', [`rt-${worker}`, worker]);
  fs.mkdirSync(path.join(root, 'openclaw', 'agents', `rt-${worker}`), { recursive: true });
  const configPath = path.join(root, 'openclaw', 'openclaw.json');
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  cfg.agents.list.push({ id: `rt-${worker}` });
  fs.writeFileSync(configPath, JSON.stringify(cfg));
  return worker;
}

/** One company on the box: General Task (the catch-all) + an existing Security workspace. */
let box: { company: string; general: string; security: string } | undefined;
function fixture() {
  if (!box) {
    const co = company('security-box');
    box = {
      company: co,
      general: department(co, 'general-task', 'General Task'),
      security: department(co, 'security', 'Security Team'),
    };
  }
  return box;
}

test('an existing Security workspace loads with its routing keywords', () => {
  const f = fixture();
  const departments = config.loadDepartments(f.company);
  const security = departments.find((d) => d.id === 'security');
  assert.ok(security, `security workspace missing from ${JSON.stringify(departments.map((d) => d.id))}`);
  assert.equal(security!.name, 'Security Team');
  // The floor row's keyword set, restored hint-only.
  for (const kw of ['security', 'incident', 'breach', 'credential', 'vulnerability', 'phishing', 'access control']) {
    assert.ok(security!.keywords.includes(kw), `security keywords lost '${kw}'`);
  }
  assert.equal(security!.priority, 9);
  for (const role of ['Security Monitor', 'Incident Responder', 'Credential Auditor']) {
    assert.ok(security!.agentRoles.includes(role), `security roles lost '${role}'`);
  }
  // A purpose that names the work (used by the model pick), not a bare name.
  assert.match(security!.purpose, /incident response/i);
  assert.match(security!.purpose, /vulnerability/i);
});

test('security work routes to the Security workspace, not General Task', async () => {
  const f = fixture();
  const titles = [
    'Rotate the leaked API key and revoke the sessions',
    'Investigate the phishing alert and check the firewall rule',
    'Patch the zero-day vulnerability and log the incident',
  ];
  for (const title of titles) {
    const decision = await router.routeTaskDecision({
      title,
      priority: 'medium',
      company_id: f.company,
    });
    assert.equal(decision.status, 'assigned', JSON.stringify(decision));
    if (decision.status !== 'assigned') return;
    assert.equal(
      decision.routing.agentId,
      f.security,
      `${title} -> ${decision.routing.department} (${decision.routing.reason})`,
    );
  }
});

test('the 26-department floor and canonical set are unchanged (hint-only)', () => {
  assert.equal(config.DEFAULT_DEPARTMENTS.length, 26, 'the 26-row floor is unchanged');
  assert.ok(
    !config.DEFAULT_DEPARTMENTS.some((d) => d.id === 'security'),
    'Security must not rejoin the floor',
  );
  assert.equal(slugs.CANONICAL_SLUGS.size, 26, 'the canonical slug set is unchanged');
  assert.ok(!slugs.CANONICAL_SLUGS.has('security'), 'security is not a canonical floor slug');
  // The hint is present, and it is the only place the keywords live.
  const hint = supplemental.SUPPLEMENTAL_DEPARTMENT_HINTS.find((d) => d.id === 'security');
  assert.ok(hint, 'supplemental Security hint missing');
  assert.ok(hint!.keywords.length >= 30, `hint keyword set shrank to ${hint!.keywords.length}`);
  // 'security' passes through the canonical resolver untouched, so the hint
  // key and the workspace id can never be rewritten into another department.
  assert.equal(slugs.canonicalDeptSlug('security'), 'security');
  assert.equal(slugs.canonicalDeptSlug('dept-security'), 'security');
});

test('a box with no Security workspace gains nothing from the hint', () => {
  // loadDepartments over an empty company fails closed (no floor, no hint rows).
  const empty = company('no-security-box');
  assert.deepEqual(config.loadDepartments(empty), [], 'the hint invented a workspace');
  // The step-3 floor itself never carries Security.
  assert.ok(
    !config.getDefaultFloorDepartments().some((d) => d.id === 'security'),
    'Security leaked into the fallback floor',
  );
});
