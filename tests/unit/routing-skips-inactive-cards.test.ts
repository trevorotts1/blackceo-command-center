/**
 * Routing and assignment never pick an inactive card (`agents.is_active = 0`).
 *
 * The board under test is a consolidated company: a folded specialty (marketing,
 * crm, ...) keeps its live workspace, its own old cards are inactive, and
 * `workspaces.head_agent_id` names the ONE active card, which sits in the
 * consolidated department's workspace. Work tagged with the old name must reach
 * that live head: not the inactive card, and not General Task.
 *
 * Every case drives the real router, sweep, dispatcher or route against a
 * throwaway database. The only stub is the gateway socket.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHmac, randomUUID } from 'node:crypto';
import { NextRequest } from 'next/server';

const root = process.env.CC_TEST_FIXTURE_ROOT!;
const WEBHOOK_SECRET = 'inactive-cards-fixture-secret';
Object.assign(process.env, {
  HOME: root, USERPROFILE: root,
  OPENCLAW_ROOT: path.join(root, 'openclaw'), OPENCLAW_WORKSPACE_ROOT: root, WORKSPACE_BASE_PATH: root,
  OPENCLAW_CLI_BIN: '/usr/bin/false', OPENCLAW_GATEWAY_URL: 'not-a-valid-url', OPENCLAW_GATEWAY_TOKEN: '',
  DISABLE_CRON: '1', DISABLE_BRIDGE_BOOTSTRAP: '1', OWNER_NOTIFY_TELEGRAM_DISABLED: '1', CAMPAIGN_BOARD_FEED_DISABLED: '1',
  DECISION_ENGINE_MODE: 'off', SOP_EMBEDDING_PROVIDER: 'openai', OPENAI_API_KEY: '',
  INTAKE_ADVANCE_GRACE_SECONDS: '0', CEO_DELEGATION_GRACE_SECONDS: '0',
  SOVEREIGN_DEFAULT_MODEL: 'openrouter/deepseek/deepseek-chat', ALLOW_INSECURE_OPEN_API: 'true',
  WEBHOOK_SECRET, MC_COMPANY_ID: 'client-a', MC_API_TOKEN: 'fixture-token', MC_INSTALLATION_ID: 'fixture-install',
  MC_TENANT_REGISTRY_JSON: JSON.stringify({
    localhost: { kind: 'self', tenantId: 'client-a', companyId: 'client-a', installationId: 'fixture-install' },
  }),
});
for (const key of ['GOOGLE_API_KEY', 'GOOGLE_GENERATIVE_AI_API_KEY', 'GEMINI_API_KEY', 'OPENROUTER_API_KEY']) delete process.env[key];
const originalFetch = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('fixture forbids network'); };

const HEAD = 'head-agent-dept-marketing-growth';
const HOME_WS = 'dept-marketing-growth';
const OLD_CARD = 'head-agent-marketing';
const GENERAL = 'dept-general-task';
const RUNTIMES = ['main', 'dept-general-task', 'dept-marketing-growth', 'dept-finance-legal', 'dept-custom-a'];

let db: typeof import('../../src/lib/db');
let router: typeof import('../../src/lib/routing/department-router');
let runtime: typeof import('../../src/lib/routing/executor-runtime');
let intake: typeof import('../../src/lib/jobs/intake-advance-sweep');
let healer: typeof import('../../src/lib/jobs/heal-phantom-assignments');
const sent: string[] = [];

test.before(async () => {
  for (const id of [...RUNTIMES, 'dept-marketing']) fs.mkdirSync(path.join(root, 'openclaw', 'agents', id), { recursive: true });
  // `dept-marketing` keeps its folder on disk and is not registered: a retired agent.
  fs.writeFileSync(path.join(root, 'openclaw', 'openclaw.json'), JSON.stringify({ agents: { list: RUNTIMES.map((id) => ({ id })) } }));
  db = await import('../../src/lib/db');
  db.getDb();
  router = await import('../../src/lib/routing/department-router');
  runtime = await import('../../src/lib/routing/executor-runtime');
  intake = await import('../../src/lib/jobs/intake-advance-sweep');
  healer = await import('../../src/lib/jobs/heal-phantom-assignments');
  const { getOpenClawClient } = await import('../../src/lib/openclaw/client');
  const client = getOpenClawClient();
  client.isConnected = () => true;
  client.call = (async (method: string, params?: { sessionKey?: string }) => {
    if (method === 'chat.send') sent.push(String(params?.sessionKey));
    return { ok: true };
  }) as typeof client.call;
});
test.after(async () => {
  globalThis.fetch = originalFetch;
  const { getOpenClawClient } = await import('../../src/lib/openclaw/client');
  getOpenClawClient().disconnect();
  const g = globalThis as unknown as Record<string, NodeJS.Timeout | undefined>;
  if (g['__openclaw_cache_cleanup_timer__']) clearInterval(g['__openclaw_cache_cleanup_timer__']);
  db.closeDb();
});

function workspace(id: string, slug: string, name: string, head: string | null, group: string | null, company = 'client-a') {
  db.run('INSERT INTO workspaces(id,name,slug,company_id,head_agent_id,department_group) VALUES(?,?,?,?,?,?)', [id, name, slug, company, head, group]);
}
function card(id: string, ws: string, over: Record<string, string | number | null> = {}) {
  const row = { id, name: id, role: 'Department Head', status: 'standby', is_master: 0, is_active: 1, workspace_id: ws, model: 'deepseek/deepseek-v4-flash', ...over };
  db.run(`INSERT INTO agents(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map(() => '?').join(',')})`, Object.values(row));
}
/** One consolidated company: `marketing` is folded into `marketing-growth`; General Task and the CEO are live. */
function board() {
  db.getDb().pragma('foreign_keys = OFF');
  for (const table of ['task_events', 'events', 'task_activities', 'task_executions', 'tasks', 'agents', 'workspaces']) db.run(`DELETE FROM ${table}`);
  for (const company of ['client-a', 'client-b']) db.run('INSERT OR IGNORE INTO companies(id,name,slug) VALUES(?,?,?)', [company, company, company]);
  workspace('marketing', 'marketing', 'Marketing', HEAD, 'marketing-growth');
  card(OLD_CARD, 'marketing', { is_active: 0, name: 'Old Marketing Lead' });
  card('qc-agent-marketing', 'marketing', { is_active: 0, role: 'QC Specialist', role_type: 'qc' });
  workspace(HOME_WS, 'marketing-growth', 'Marketing & Growth', HEAD, 'marketing-growth');
  card(HEAD, HOME_WS, { openclaw_agent_id: 'dept-marketing-growth', name: 'Growth Lead' });
  workspace('general-task', 'general-task', 'General Task', GENERAL, 'general');
  card(GENERAL, 'general-task', { openclaw_agent_id: 'dept-general-task', role: 'General Specialist' });
  workspace('ceo', 'ceo', 'CEO', 'main', 'leadership-planning');
  // Pin the CEO's created_at so "oldest master is the default" never depends on today's date
  // (the inactive-card test adds a second-ceo with created_at 2027-01-01).
  card('main', 'ceo', { openclaw_agent_id: 'main', role: 'CEO', is_master: 1, created_at: '2020-01-01' });
  db.getDb().pragma('foreign_keys = ON');
  sent.length = 0;
}
function task(over: Record<string, string | number | null> = {}): string {
  const row = { id: randomUUID(), title: 'Plan the spring campaign', description: 'A brief with enough detail to act on.', status: 'inbox', priority: 'medium',
    workspace_id: 'marketing', department: 'marketing', created_at: '2020-01-01', updated_at: '2020-01-01', ...over };
  db.run(`INSERT INTO tasks(${Object.keys(row).join(',')}) VALUES(${Object.keys(row).map(() => '?').join(',')})`, Object.values(row));
  return row.id as string;
}
const taskRow = (id: string) => db.queryOne<{ assigned_agent_id: string | null; workspace_id: string; department: string; status: string; routing_reason: string | null }>(
  'SELECT assigned_agent_id, workspace_id, department, status, routing_reason FROM tasks WHERE id=?', [id])!;
const ask = (over: Partial<Parameters<typeof router.routeTaskDecision>[0]> = {}) =>
  router.routeTaskDecision({ title: 'zxqv blorpt', priority: 'medium', company_id: 'client-a', ...over });
function assignedTo(decision: Awaited<ReturnType<typeof ask>>, agentId: string, workspaceId: string) {
  assert.equal(decision.status, 'assigned', JSON.stringify(decision));
  if (decision.status !== 'assigned') throw new Error('unreachable');
  assert.deepEqual([decision.routing.agentId, decision.routing.workspaceId], [agentId, workspaceId]);
  return decision.routing;
}

test('work tagged with an old specialty name lands on the live department head', async () => {
  board();
  for (const department of ['marketing', 'Marketing', 'dept-marketing']) {
    const routing = assignedTo(await ask({ department }), HEAD, HOME_WS);
    assert.equal(routing.method, 'explicit', 'not the General Task catch-all');
    assert.deepEqual([routing.department, routing.specialty, routing.companyId], ['Marketing', 'marketing', 'client-a']);
  }
  const plain = await router.routeTask({ title: 'zxqv blorpt', priority: 'medium', workspace_id: 'marketing', department: 'marketing' });
  assert.equal(plain?.agentId, HEAD);
});

test('an automatic pick of the folded specialty follows the same rule', async (t) => {
  const text = { title: 'Launch the marketing campaign', description: 'Brand awareness and email newsletter for the campaign.' };
  await t.test('keyword', async () => {
    board();
    const routing = assignedTo(await ask(text), HEAD, HOME_WS);
    assert.deepEqual([routing.method, routing.specialty], ['keyword', 'marketing']);
  });
  await t.test('semantic', async () => {
    board();
    // The department text and the task text share one vector; every other text gets an orthogonal one.
    globalThis.fetch = async (_url, init) => {
      const { input } = JSON.parse(String((init as RequestInit).body)) as { input: string | string[] };
      const vector = (s: string) => Array.from({ length: 768 }, (_, i) => Number(i === (/Marketing\. |spring brief/.test(s) ? 0 : 1)));
      return new Response(JSON.stringify({ embeddings: [input].flat().map(vector) }), { status: 200 });
    };
    process.env.SOP_EMBEDDING_PROVIDER = 'ollama';
    try {
      const routing = assignedTo(await ask({ title: 'spring brief' }), HEAD, HOME_WS);
      assert.deepEqual([routing.method, routing.specialty], ['semantic', 'marketing']);
    } finally {
      process.env.SOP_EMBEDDING_PROVIDER = 'openai';
      globalThis.fetch = async () => { throw new Error('fixture forbids network'); };
    }
  });
  await t.test('decision engine', async () => {
    board();
    const core = path.join(root, 'fake-core.py');
    fs.writeFileSync(core, `import json, sys
if "--capability" in sys.argv:
    print(json.dumps({"schemaVersion": "1.1.0"}))
else:
    req = json.loads(sys.stdin.read())
    print(json.dumps({"schemaVersion": "1.1.0", "configRevision": req.get("configRevision"), "evaluatedAt": "2026-01-01T00:00:00.000Z",
        "recommendation": {"roleId": "none_suitable", "confidence": 0.0, "rationale": "fake"}, "intent": "task_request", "intentSource": "heuristic",
        "route": {"action": "route", "department": "marketing", "confidence": 1.0, "fallback": False, "catalog": "request"}}))
`);
    Object.assign(process.env, { DECISION_ENGINE_MODE: 'auto', DECISION_ENGINE_CORE_PATH: core });
    try {
      const routing = assignedTo(await ask(), HEAD, HOME_WS);
      assert.match(routing.reason, /department chosen by decision engine/);
      assert.equal(routing.specialty, 'marketing');
    } finally {
      process.env.DECISION_ENGINE_MODE = 'off';
      delete process.env.DECISION_ENGINE_CORE_PATH;
    }
  });
});

test('an owner who names an inactive card gets the unresolved-name hold, never a pick', async () => {
  board();
  for (const name of [OLD_CARD, 'Old Marketing Lead', 'old marketing']) {
    const decision = await ask({ target_agent: name });
    assert.equal(decision.status, 'no_capable_worker', name);
  }
  assignedTo(await ask({ target_agent: 'Growth Lead' }), HEAD, HOME_WS);
  // A live card sharing the retired card's name is no longer ambiguous.
  card('live-namesake', 'general-task', { name: 'Old Marketing Lead' });
  assignedTo(await ask({ target_agent: 'Old Marketing Lead' }), 'live-namesake', 'general-task');
});

test('resolveDepartmentHead ignores an inactive card holding the same binding', async () => {
  board();
  db.run('UPDATE agents SET openclaw_agent_id=? WHERE id=?', ['dept-marketing-growth', OLD_CARD]);
  for (const name of ['marketing-growth', 'marketing', 'communications']) {
    const head = runtime.resolveDepartmentHead(name, { companyId: 'client-a' });
    assert.deepEqual([head.agentId, head.holdReason], [HEAD, null], name);
  }
  // The binding gone from the live card, the workspaces still name it: one head named by several rows is one head.
  db.run('UPDATE agents SET openclaw_agent_id=NULL WHERE id=?', [HEAD]);
  assert.equal(runtime.resolveDepartmentHead('marketing-growth', { companyId: 'client-a' }).agentId, HEAD);
  // The inactive card alone is no head.
  db.run('UPDATE workspaces SET head_agent_id=?', [OLD_CARD]);
  const none = runtime.resolveDepartmentHead('marketing', { companyId: 'client-a' });
  assert.deepEqual([none.agentId, none.ambiguous], [null, undefined]);
});

test('two live heads stay a hold, not a pick and not General Task', async () => {
  board();
  db.run('UPDATE workspaces SET head_agent_id=NULL WHERE id IN (?,?)', ['marketing', HOME_WS]);
  card('second-head', HOME_WS, { openclaw_agent_id: 'dept-marketing-growth' });
  const decision = await ask({ department: 'marketing' });
  assert.equal(decision.status, 'ambiguous');
  if (decision.status !== 'assigned') assert.match(decision.reason, /more than one live head/);
});

test('an old-name task goes from unassigned to dispatched on the live head, and no heal pass undoes it', async () => {
  board();
  db.run(`INSERT OR IGNORE INTO sops(id,name,slug,steps,success_criteria,department,created_at,updated_at)
    VALUES('sop-fixture','Campaign Plan','campaign-plan','Step 1.','Done.','marketing','2020-01-01','2020-01-01')`);
  const ready = { sop_id: 'sop-fixture', persona_id: 'fixture-persona' };
  const unassigned = task(ready);
  const onDeadCard = task({ ...ready, status: 'backlog', assigned_agent_id: OLD_CARD });
  await intake.runIntakeAdvanceSweep();
  for (const id of [unassigned, onDeadCard]) {
    const row = taskRow(id);
    assert.deepEqual([row.assigned_agent_id, row.workspace_id, row.department], [HEAD, HOME_WS, 'marketing'], 'the head, its workspace, the recorded specialty');
    assert.equal(row.status, 'in_progress', 'really dispatched, not held');
  }
  assert.equal(sent.length, 2);
  assert.ok(sent.every((key) => key.startsWith('agent:dept-marketing-growth:')), String(sent));
  assert.equal(healer.healPhantomAssignmentsBatch({ healedBy: 'test' }).healed, 0);
  assert.equal(taskRow(unassigned).assigned_agent_id, HEAD);
});

test('a card addressed to the department keeps its specialty lane and is dispatched to the head, first try or a later sweep', async () => {
  board();
  const { POST } = await import('../../src/app/api/tasks/ingest/route');
  const ingest = async (payload: Record<string, unknown>) => {
    const body = JSON.stringify({ idempotency_key: randomUUID(), ...payload });
    const res = await POST(new NextRequest('http://localhost/api/tasks/ingest', {
      method: 'POST', body,
      headers: { 'content-type': 'application/json', 'x-webhook-signature': createHmac('sha256', WEBHOOK_SECRET).update(body).digest('hex') },
    }));
    assert.equal(res.status, 201, await res.clone().text());
    return (await res.json()) as { task_id: string; specialty?: string };
  };
  const old = await ingest({ title: 'Plan the autumn campaign', department_slug: 'marketing' });
  assert.deepEqual([taskRow(old.task_id).assigned_agent_id, taskRow(old.task_id).workspace_id, taskRow(old.task_id).department], [HEAD, HOME_WS, 'marketing']);

  const whole = await ingest({ title: 'Plan the winter marketing campaign', department_slug: 'marketing-growth' });
  const row = taskRow(whole.task_id);
  assert.equal(row.assigned_agent_id, HEAD);
  // The head sits in another workspace than this lane; the lane names it as head, so it may start.
  db.run("UPDATE tasks SET workspace_id='marketing', status='backlog' WHERE id=?", [whole.task_id]);
  assert.equal(intake.normalizeIntakeForDispatch(whole.task_id), true);
  const head = db.queryOne<import('../../src/lib/types').Agent>('SELECT * FROM agents WHERE id=?', [HEAD])!;
  assert.equal(runtime.resolveSpecialistSessionKey(head, 'sid', 'marketing', 'test'), 'agent:dept-marketing-growth:sid', 'never the retired folder');
  // Any other card of another workspace is still refused.
  db.run('UPDATE tasks SET assigned_agent_id=? WHERE id=?', [GENERAL, whole.task_id]);
  assert.equal(intake.normalizeIntakeForDispatch(whole.task_id), false);
});

test('the persona is still chosen for the specialty after the card moves to the head\'s workspace', async () => {
  board();
  for (const [department, persona] of [['marketing', 'specialty-voice'], ['marketing-growth', 'home-voice']]) {
    db.run(`INSERT INTO persona_assignment(department_id,task_category,persona_id,persona_name,persona_mode,last_assigned_at)
      VALUES(?,'general',?,?,'leadership','2026-01-01')`, [department, persona, persona]);
  }
  process.env.PERSONA_FIXTURE_JSON = '{}'; // no selection: the pin falls back to the department's own voice
  try {
    const { createTaskCore } = await import('../../src/lib/tasks');
    const input = { title: 'Check the vendor spreadsheet totals', department: 'marketing', idempotency_company_id: 'client-a' };
    const ids = [
      (await createTaskCore({ ...input, workspace_id: 'marketing' }))!.task.id, // routed here
      (await createTaskCore({ ...input, title: 'Check the supplier spreadsheet totals', workspace_id: HOME_WS, assigned_agent_id: HEAD }))!.task.id, // routed by ingest
    ];
    const persona = (id: string) => db.queryOne<{ persona_id: string | null }>('SELECT persona_id FROM tasks WHERE id=?', [id])?.persona_id;
    for (let i = 0; i < 100 && ids.some((id) => !persona(id)); i++) await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual(ids.map(persona), ['specialty-voice', 'specialty-voice']);
    assert.deepEqual(ids.map((id) => taskRow(id).workspace_id), [HOME_WS, HOME_WS]);
  } finally {
    delete process.env.PERSONA_FIXTURE_JSON;
  }
});

test('a department with its own active workers keeps the suitability and load pick', async () => {
  board();
  workspace('sales', 'sales', 'Sales', HEAD, 'sales-partnerships');
  card('sales-a', 'sales', { role: 'Sales Specialist' });
  card('sales-b', 'sales', { role: 'Sales Specialist' });
  card('sales-retired', 'sales', { role: 'Sales Specialist', is_active: 0 });
  task({ status: 'in_progress', assigned_agent_id: 'sales-a', workspace_id: 'sales', department: 'sales' });
  const routing = assignedTo(await ask({ department: 'sales' }), 'sales-b', 'sales');
  assert.equal(routing.specialty, undefined);
  assert.match(routing.reason, /role-fit agent selected/);
});

test('no live head at all, or only the CEO or a QC card as head, keeps the General Task catch-all', async () => {
  board();
  workspace('dept-custom-a', 'custom-a', 'Custom A', null, null);
  card('0123456789abcdef', 'dept-custom-a', { is_active: 0 });
  const general = async () => {
    const routing = assignedTo(await ask({ department: 'custom-a' }), GENERAL, 'general-task');
    assert.equal(routing.method, 'general');
    assert.match(routing.reason, /^\[catch-all\]/);
  };
  await general();
  for (const head of ['0123456789abcdef', 'main', 'qc-agent-live']) {
    if (head === 'qc-agent-live') card(head, HOME_WS, { role_type: 'qc', role: 'QC Specialist' });
    db.run('UPDATE workspaces SET head_agent_id=? WHERE id=?', [head, 'dept-custom-a']);
    await general();
  }
  assert.equal(assignedTo(await ask({ department: 'General Task' }), GENERAL, 'general-task').method, 'general');
  // With General's own card retired, the CEO is the catch-all, never the retired card.
  db.run('UPDATE agents SET is_active=0 WHERE id=?', [GENERAL]);
  assert.equal(assignedTo(await ask({ department: 'custom-a' }), 'main', 'ceo').method, 'escalation');
});

test('archived workspaces and other companies never supply the head', async () => {
  board();
  workspace('general-b', 'general-task-b', 'General Task', null, null, 'client-b');
  card('general-card-b', 'general-b');
  // Company B's folded row names company A's head card.
  workspace('legal-b', 'legal-b', 'Legal', HEAD, 'finance-legal', 'client-b');
  card('old-legal-b', 'legal-b', { is_active: 0 });
  const foreign = await ask({ company_id: 'client-b', department: 'Legal' });
  assignedTo(foreign, 'general-card-b', 'general-b');
  assert.equal(runtime.resolveDepartmentHead('legal-b', { companyId: 'client-b' }).agentId, null);
  assignedTo(await ask({ department: 'marketing' }), HEAD, HOME_WS);
  // The head's own workspace archived: it is no longer a place work can go.
  db.run("UPDATE workspaces SET archived_at='2026-01-01' WHERE id=?", [HOME_WS]);
  assignedTo(await ask({ department: 'marketing' }), GENERAL, 'general-task');
});

test('no explicit door assigns an inactive card, and a save that repeats the old assignee still works', async () => {
  board();
  const { createTaskCore } = await import('../../src/lib/tasks');
  await assert.rejects(createTaskCore({ title: 'Explicit retired pick', workspace_id: 'marketing', assigned_agent_id: OLD_CARD, idempotency_company_id: 'client-a' }), /no longer active/);

  const { POST: bulk } = await import('../../src/app/api/tasks/bulk/route');
  const id = task({ status: 'done', assigned_agent_id: OLD_CARD });
  const assign = async (agentId: string) => (await (await bulk(new Request('http://localhost/api/tasks/bulk', {
    method: 'POST', body: JSON.stringify({ operation: 'assign', taskIds: [id], agentId }),
  }) as never)).json()) as { ok: number; failed: number };
  assert.deepEqual([(await assign('qc-agent-marketing')).failed, taskRow(id).assigned_agent_id], [1, OLD_CARD]);
  assert.equal((await assign(HEAD)).ok, 1);

  const { PATCH } = await import('../../src/app/api/tasks/[id]/route');
  const patch = (body: unknown) => PATCH({
    json: async () => body, headers: new Headers({ host: 'localhost', authorization: 'Bearer fixture-token' }),
  } as never, { params: Promise.resolve({ id }) });
  assert.equal((await patch({ assigned_agent_id: OLD_CARD })).status, 400);
  assert.equal(taskRow(id).assigned_agent_id, HEAD);
  db.run('UPDATE tasks SET assigned_agent_id=? WHERE id=?', [OLD_CARD, id]);
  assert.equal((await patch({ title: 'Edited title', assigned_agent_id: OLD_CARD })).status, 200);
});

test('an inactive card is not offered as another orchestrator and not accepted by a council plan', async () => {
  board();
  card('second-ceo', 'ceo', { is_master: 1, is_active: 0, created_at: '2027-01-01' });
  const { GET: orchestra } = await import('../../src/app/api/openclaw/orchestra/route');
  const { POST: plan } = await import('../../src/app/api/tasks/[id]/planning/route');
  const { POST: dispatch } = await import('../../src/app/api/tasks/[id]/dispatch/route');
  const id = task({ workspace_id: 'ceo', department: 'ceo', assigned_agent_id: 'main', status: 'backlog' });
  const offered = async () => {
    const listed = (await (await orchestra(new NextRequest('http://localhost/api/openclaw/orchestra?workspace_id=ceo'))).json()) as { orchestratorCount: number };
    const params = { params: Promise.resolve({ id }) };
    const planned = await (await plan(new NextRequest(`http://localhost/api/tasks/${id}/planning`, { method: 'POST' }), params)).text();
    const sentTo = await (await dispatch(new NextRequest(`http://localhost/api/tasks/${id}/dispatch`, { method: 'POST', body: '{}' }), params)).text();
    return [listed.orchestratorCount, planned.includes('second-ceo'), sentTo.includes('second-ceo')];
  };
  db.run("UPDATE agents SET is_active=1 WHERE id='second-ceo'");
  assert.deepEqual(await offered(), [1, true, true], 'control: a live second orchestrator is offered by all three');
  db.run("UPDATE agents SET is_active=0 WHERE id='second-ceo'");
  assert.deepEqual(await offered(), [0, false, false]);

  const { CouncilActionExecutionGuard } = await import('../../src/lib/council/kanban/action-execution');
  const failures = (agentId: string) => CouncilActionExecutionGuard.prototype.confirmDestinationReadiness.call(
    { db: db.getDb() }, { tenant_id: 'client-a', company_id: 'client-a' },
    { items: [{ action_id: 'a1', assigned_agent_id: agentId, sop_id: null, persona_id: null }] } as never).failures.length;
  assert.deepEqual([failures(HEAD), failures(OLD_CARD)], [0, 1]);
});

test('a card retired between the route and the commit is not assigned', async () => {
  board();
  const id = task();
  const decision = await ask({ department: 'marketing' });
  assert.equal(decision.status, 'assigned');
  db.run('UPDATE agents SET is_active=0 WHERE id=?', [HEAD]);
  const snapshot = db.queryOne<Parameters<typeof intake.commitIntakeAssignment>[0]>(
    'SELECT t.*, w.company_id FROM tasks t JOIN workspaces w ON w.id=t.workspace_id WHERE t.id=?', [id])!;
  assert.equal(intake.commitIntakeAssignment(snapshot, decision as never), false);
  const { readAutoRouteSnapshot, commitAutoRouteDecision } = await import('../../src/lib/routing/owner-direct-continuation');
  assert.equal(commitAutoRouteDecision(readAutoRouteSnapshot(id)!, {
    agentId: HEAD, agentName: 'Growth Lead', department: 'Marketing', workspaceId: HOME_WS, companyId: 'client-a', reason: 'fixture',
    preference: 'normal_delegation', preferenceEvidence: null }), false);
  assert.equal(taskRow(id).assigned_agent_id, null);
});

test('the auto-route door and the re-homing sweep move the card to the head and dispatch it', async () => {
  board();
  const { autoRouteTask } = await import('../../src/lib/routing/auto-route');
  const viaDoor = task({ status: 'backlog' });
  const dispatched: string[] = [];
  const result = await autoRouteTask(viaDoor, null, { dispatch: async (id) => { dispatched.push(id); }, notifyAssigned: () => {} });
  assert.equal(result.routed, true, JSON.stringify(result));
  assert.deepEqual([taskRow(viaDoor).assigned_agent_id, taskRow(viaDoor).workspace_id, dispatched], [HEAD, HOME_WS, [viaDoor]]);

  process.env.CEO_DELEGATION_SWEEP_ENABLED = '1';
  try {
    const failedReview = task({ status: 'backlog', assigned_agent_id: OLD_CARD, qc_reroute_attempts: 1 });
    const { runCeoDelegationSweep } = await import('../../src/lib/jobs/ceo-delegation-sweep');
    await runCeoDelegationSweep();
    const row = taskRow(failedReview);
    assert.deepEqual([row.assigned_agent_id, row.workspace_id, row.department], [HEAD, HOME_WS, 'marketing']);
    assert.equal(intake.normalizeIntakeForDispatch(failedReview), true, 'a later sweep may start it');
  } finally {
    delete process.env.CEO_DELEGATION_SWEEP_ENABLED;
  }
});

// Last: these two change the agents table itself.
test('is_active NULL counts as active for the picks and for the heal pass', async () => {
  board();
  db.getDb().exec('DROP INDEX IF EXISTS idx_agents_is_active; ALTER TABLE agents DROP COLUMN is_active; ALTER TABLE agents ADD COLUMN is_active INTEGER');
  db.run('UPDATE agents SET is_active=0 WHERE workspace_id=?', ['marketing']);
  assert.equal(db.queryOne<{ is_active: null }>('SELECT is_active FROM agents WHERE id=?', [HEAD])?.is_active, null);
  assignedTo(await ask({ department: 'marketing' }), HEAD, HOME_WS);
  const id = task({ status: 'assigned', assigned_agent_id: HEAD, workspace_id: HOME_WS });
  assert.equal(healer.healPhantomAssignmentsBatch({ healedBy: 'test' }).healed, 0);
  assert.equal(taskRow(id).assigned_agent_id, HEAD);
});

test('a database without the column routes and heals without an error', async () => {
  board();
  db.getDb().exec('ALTER TABLE agents DROP COLUMN is_active');
  assignedTo(await ask({ department: 'marketing' }), OLD_CARD, 'marketing');
  assert.equal(runtime.resolveDepartmentHead('marketing-growth', { companyId: 'client-a' }).agentId, HEAD);
  assert.equal(healer.healPhantomAssignmentsBatch({ healedBy: 'test' }).healed, 0);
});
