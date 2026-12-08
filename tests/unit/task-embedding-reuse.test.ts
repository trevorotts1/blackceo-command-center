/**
 * D-04 — one request embeds its task text once, not twice.
 *
 * The procedure vote (sop-vote.ts) and the model pick's shortlist
 * (department-router.ts::semanticRankDepartments) embed the SAME task text in
 * one request today. This test drives a single request through the real
 * pickDepartment() tail (order: [] -> tail sop -> model), with the SOP vote
 * losing inside its own gate so the model pick IS reached, and counts the
 * embedding calls carrying the request text on the wire.
 *
 * PRE-FIX: 2 request-text embeddings (vote + shortlist).
 * POST-FIX: 1 (the vote's result is remembered; the shortlist reads it back),
 * and a second identical request is 0.
 *
 * Provider is local Ollama (fake /api/embed) because it is one-text-per-call,
 * so "calls carrying this text" is an unambiguous count. No network is made.
 */
import './_isolated-db';
import test from 'node:test';
import assert from 'node:assert/strict';

const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_FETCH = global.fetch;

const OLLAMA_URL = 'http://wfc-d04-replay.invalid';
const MODEL = 'embeddinggemma-2:740m';
const DIMS = 768;
const TASK = 'Reconcile the month-end bank statement';
// localEmbedText adds the embeddinggemma query prefix for the task text.
const TASK_WIRE = `task: search result | query: ${TASK}`;

let taskTextCalls = 0;
const allInputs: string[] = [];

/** A unit vector on one axis — orthogonal axes give cosine 0. */
function axis(i: number): number[] {
  const v = new Array(DIMS).fill(0);
  v[i] = 1;
  return v;
}

function installFakeOllama(): void {
  taskTextCalls = 0;
  allInputs.length = 0;
  // @ts-expect-error — test-only global fetch override
  global.fetch = async (url: string | URL | Request, init?: RequestInit) => {
    if (!String(url).startsWith(OLLAMA_URL)) throw new Error(`D-04 test forbids network: ${String(url)}`);
    const input = String(JSON.parse(String(init?.body)).input);
    allInputs.push(input);
    if (input === TASK_WIRE) taskTextCalls += 1;
    const values = input === TASK_WIRE ? axis(0) : axis(1);
    return new Response(JSON.stringify({ embeddings: [values] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
}

function restoreFetch(): void {
  global.fetch = ORIGINAL_FETCH;
}

function restoreEnv(): void {
  for (const k of Object.keys(process.env)) if (!(k in ORIGINAL_ENV)) delete process.env[k];
  Object.assign(process.env, ORIGINAL_ENV);
}

function makeDept(id: string, name: string, purpose: string, keywords: string[] = []) {
  return { id, name, purpose, keywords, agentRoles: [name + ' Specialist'], priority: 5 };
}

test('D-04: a request that reaches the model pick embeds its task text exactly once', async (t) => {
  Object.assign(process.env, {
    DECISION_ENGINE_MODE: 'off',
    SOP_EMBEDDING_PROVIDER: 'ollama',
    SOP_EMBEDDING_OLLAMA_URL: OLLAMA_URL,
    SOP_EMBEDDING_MODEL: MODEL,
    SOP_EMBEDDING_DIMS: String(DIMS),
    SOP_EMBEDDING_GEMINI_FALLBACK: '0',
  });
  for (const k of ['GOOGLE_API_KEY', 'GEMINI_API_KEY', 'GOOGLE_AI_STUDIO_API_KEY', 'OPENAI_API_KEY']) delete process.env[k];
  installFakeOllama();

  t.after(() => {
    restoreFetch();
    restoreEnv();
  });

  // Seed ONE live SOP whose vector is orthogonal to the task's, so the vote
  // runs and embeds (its gate then rejects: topSimilarity 0 < 0.72) and the
  // model pick's shortlist is the second consumer of the same text.
  const db = (await import('../../src/lib/db')).getDb();
  db.prepare('DELETE FROM sops').run();
  db.prepare('INSERT INTO sops (id, name, slug, department, task_keywords, steps) VALUES (?, ?, ?, ?, ?, ?)').run(
    'd04-sop-reconcile', 'Reconcile the month-end statement', 'd04-reconcile', 'finance', 'reconcile bank statement', '[]',
  );
  db.prepare('INSERT INTO sop_embeddings (sop_id, embedding, embedding_model, embedding_dims) VALUES (?, ?, ?, ?)').run(
    'd04-sop-reconcile', Buffer.from(new Float32Array(axis(2)).buffer), MODEL, DIMS,
  );

  const { pickDepartment } = await import('../../src/lib/routing/department-router');
  const { __resetSopVoteIndex } = await import('../../src/lib/routing/sop-vote');
  __resetSopVoteIndex();

  const departments = [
    makeDept('finance', 'Finance', 'Bookkeeping, invoices, payroll, reconciliation.', ['finance', 'reconcile']),
    makeDept('marketing', 'Marketing', 'Campaigns, brand, email, SEO.', ['marketing', 'campaign']),
  ];

  // order: [] -> the primary pickers are skipped; tail: sop -> model.
  const pick = await pickDepartment(
    { title: TASK, description: '', priority: 'medium' },
    departments,
    { order: [], tail: ['sop', 'model'], tiebreakSeam: { model: null, permissionOverride: false } },
  );
  assert.ok(pick, 'pickDepartment must never drop a task');

  // Defer to General Task here; the proof is the call count and the shortlist.
  assert.ok(
    allInputs.some((x) => x.startsWith('title: none | text:')),
    'the model pick shortlist must have run (it embeds the department docs) — otherwise the count below proves nothing',
  );
  assert.equal(
    taskTextCalls,
    1,
    `one request that reached the model pick must embed its task text exactly once (was 2) — got ${taskTextCalls}`,
  );

  // Remembered for the next identical request (10-minute memory).
  const before = taskTextCalls;
  await pickDepartment(
    { title: TASK, description: '', priority: 'medium' },
    departments,
    { order: [], tail: ['sop', 'model'], tiebreakSeam: { model: null, permissionOverride: false } },
  );
  assert.equal(taskTextCalls - before, 0, 'a second identical request must reuse the remembered task embedding');
});
