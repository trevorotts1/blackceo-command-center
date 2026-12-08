/**
 * WFC-3503 (Fable D-03) — the Command Center learns the `model` routing setting.
 *
 * The owner switch has a fifth value, `model` ("let my own model route").
 * Before this change the Command Center did not know the word and fell back
 * to `off` (with an "invalid decision-engine mode" warning) — so a box set to
 * `model` never called its engine at all. `model` is now a live mode treated
 * exactly like `auto`: the Command Center calls the engine and the engine
 * itself does the model pick. No model name appears in the Command Center.
 *
 * Offline only: the counting wrapper and the shipped fake core take no
 * network. The wrapper logs one line per spawn so "the engine was called
 * once" is an observed fact, not an inference.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const REAL_CORE = path.join(here, '..', 'fixtures', 'decision-engine-fake-core.py');

// ── Counting wrapper around the shipped fake core (temp dir, test-owned) ──
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-jev-model-'));
const SPAWN_LOG = path.join(root, 'spawn.log');
fs.writeFileSync(SPAWN_LOG, '');
const WRAPPER = path.join(root, 'counting-core.py');
fs.writeFileSync(
  WRAPPER,
  `#!/usr/bin/env python3
import os, subprocess, sys

kind = "capability" if "--capability" in sys.argv else "evaluate"
with open(os.environ["SPAWN_LOG"], "a") as f:
    f.write(kind + "\\n")
sys.exit(subprocess.call([sys.executable, os.environ["REAL_CORE"], *sys.argv[1:]]))
`,
);
fs.chmodSync(WRAPPER, 0o755);

// Env must land BEFORE the module under test is imported (jevMode reads it).
process.env.DECISION_ENGINE_CORE_PATH = WRAPPER;
process.env.SPAWN_LOG = SPAWN_LOG;
process.env.REAL_CORE = REAL_CORE;
process.env.DECISION_ENGINE_MODE = 'model';
delete process.env.OPENCLAW_DECISION_ENGINE_MODE;

// Capture every console.warn so the "no invalid-mode warning" claim is tested.
const warnings: string[] = [];
const realWarn = console.warn;
console.warn = (...args: unknown[]) => {
  warnings.push(args.map((a) => String(a)).join(' '));
};

test.after(() => {
  console.warn = realWarn;
  fs.rmSync(root, { recursive: true, force: true });
});

function spawnKinds(): string[] {
  return fs.readFileSync(SPAWN_LOG, 'utf8').split('\n').filter(Boolean);
}

type LiveModule = typeof import('../../src/lib/decision-engine/live');
type ModesModule = typeof import('../../src/lib/decision-engine/modes');

let live: LiveModule;
let modes: ModesModule;

test.before(async () => {
  live = await import('../../src/lib/decision-engine/live');
  modes = await import('../../src/lib/decision-engine/modes');
});

test('DECISION_ENGINE_MODE=model resolves to mode `model`, not `off`', () => {
  const mode = live.jevMode();
  assert.notEqual(mode, 'off', 'today (pre-D-03) a model box reports off and never calls the engine');
  assert.equal(mode, 'model');
});

test('model mode calls the engine once and logs no invalid-mode warning', async () => {
  warnings.length = 0; // ignore anything emitted by imports above
  const decision = await live.jevDecide('draft the launch plan', [
    { slug: 'marketing', name: 'Marketing', description: 'marketing work', keywords: ['launch'] },
  ]);

  const kinds = spawnKinds();
  const evaluates = kinds.filter((k) => k === 'evaluate');
  assert.equal(evaluates.length, 1, `engine evaluate spawns for one decision: got ${JSON.stringify(kinds)}`);
  assert.ok(
    kinds.filter((k) => k === 'capability').length >= 1,
    'model mode must probe the installed core like auto does',
  );

  // The shipped fixture answers `--evaluate` without intent/route, so the
  // bridge correctly declines the decision; what is proven here is that the
  // engine WAS consulted (today: zero spawns, mode off).
  assert.equal(decision, null);

  const invalid = warnings.filter((w) => w.includes('invalid decision-engine mode'));
  assert.deepEqual(invalid, [], 'model must be a known mode, never warned off');
});

test('parseConfiguredMode and resolveEffectivePath treat model exactly like auto', () => {
  assert.equal(modes.parseConfiguredMode('model'), 'model');
  assert.equal(modes.parseConfiguredMode('  MODEL  '), 'model');

  const input = {
    capability: { compatible: true, coreVersion: '1.1.0' } as const,
    gate: { spendAuthorized: true, dataPermitted: true, policyVersion: 'decision-policy-v1' },
    configRevision: 'cfg-1',
    shadowAllowanceApproved: false,
  };
  const asAuto = modes.resolveEffectivePath({ ...input, configuredMode: 'auto' });
  const asModel = modes.resolveEffectivePath({ ...input, configuredMode: 'model' });

  assert.deepEqual(
    { path: asModel.effectivePath, useJev: asModel.useJev, calls: asModel.jevCallsAllowed, probe: asModel.probeAllowed, shadow: asModel.shadowAllowed, skip: asModel.skipReason },
    { path: asAuto.effectivePath, useJev: asAuto.useJev, calls: asAuto.jevCallsAllowed, probe: asAuto.probeAllowed, shadow: asAuto.shadowAllowed, skip: asAuto.skipReason },
  );
  assert.equal(asModel.effectivePath, 'jev');
  assert.equal(asModel.useJev, true);
  assert.equal(asModel.configuredMode, 'model');
  assert.ok(asModel.effectiveLabel.includes('model'), 'label states the mode actually configured');
});
