/**
 * WFC D-09 — wiring contract for the assistant's department hint.
 * Ingest reads `routing_hint` and hands it to routeTask() as `agent_hint` ONLY in the bare-task auto-route
 * call; the dispatcher gives it to the model pick (agentHint) and to nothing else. Behaviour of the hint
 * itself is proven in jev502-department-picker-accuracy.test.ts (D-09 tests).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const read = (p: string) => fs.readFileSync(path.join(__dirname, '../..', p), 'utf8');
const ingest = read('src/app/api/tasks/ingest/route.ts');
const router = read('src/lib/routing/department-router.ts');

test('ingest passes routing_hint only into the bare-task auto-route routeTask call', () => {
  assert.equal(ingest.split('agent_hint: typeof body.routing_hint').length - 1, 1, 'routing_hint is read exactly once');
  const at = ingest.indexOf('agent_hint: typeof body.routing_hint');
  const call = ingest.lastIndexOf('await routeTask({', at);
  assert.ok(call > 0 && at - call < 1800, 'the read sits inside the auto-route routeTask call');
  assert.match(ingest.slice(ingest.lastIndexOf('if (!departmentSlug', call), call), /!departmentSlug && !pinnedAgentId/);
  assert.match(ingest, /routing_hint: 'string \(optional; WFC D-09/);
});

test('the dispatcher gives the hint to the model pick only', () => {
  assert.equal(router.split('opts.agentHint').length - 1, 1, 'agentHint is read once, to build the model pick guesses');
  const at = router.indexOf('opts.agentHint');
  const model = router.indexOf("if (tail.includes('model'))");
  const sop = router.indexOf("if (tail.includes('sop'))");
  assert.ok(at > model && model > sop, 'read after the engine and the SOP vote have already had their say');
  assert.match(router, /agentHint: task\.agent_hint/);
});
