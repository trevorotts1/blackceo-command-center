/**
 * D6 / WS14-c — the health route answers for the interpreter that SEARCHES.
 *
 * Persona semantic search runs in the selector's python3 spawn, not in the
 * probe's. The route must therefore tell `embedding_health.py` whether THIS
 * app's python3 can import google.genai, so a correct gemini persona index on
 * a box without the SDK is reported with the engine it needs instead of a
 * false "keyword-only / app expects another engine".
 *
 * Fails on main: the probe argv has no --persona-engine-available.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'bc-emb-engine-'));
process.env.DATABASE_PATH = path.join(TMP_DIR, 'mission-control.test.db');

test('health route passes --persona-engine-available to the probe', async () => {
  const argvFile = path.join(TMP_DIR, 'probe-argv.json');
  const probe = path.join(TMP_DIR, 'fake_embedding_health.py');
  fs.writeFileSync(
    probe,
    [
      'import json, pathlib, sys',
      `pathlib.Path(${JSON.stringify(argvFile)}).write_text(json.dumps(sys.argv[1:]))`,
      'print(json.dumps({',
      '    "check": "dual_store_embedding_health",',
      '    "status": "ok",',
      '    "degraded": False,',
      '    "asymmetric": False,',
      '    "asymmetric_detail": "stand-in probe",',
      '    "persona_index": None,',
      '    "sop_index": {},',
      '}))',
    ].join('\n')
  );

  const savedScript = process.env.EMBEDDING_HEALTH_SCRIPT;
  process.env.EMBEDDING_HEALTH_SCRIPT = probe;
  try {
    const db = await import('../../src/lib/db');
    db.getDb();
    const { GET } = await import('../../src/app/api/health/route');
    const { __resetEmbeddingsCache } = await import('../../src/lib/embeddings-cache');
    __resetEmbeddingsCache();

    const res = await GET();
    assert.equal(res.status, 200);
    assert.ok(fs.existsSync(argvFile), 'the probe must have been spawned');
    const argv = JSON.parse(fs.readFileSync(argvFile, 'utf-8')) as string[];
    const i = argv.indexOf('--persona-engine-available');
    assert.ok(i >= 0, `probe argv must carry --persona-engine-available: ${argv.join(' ')}`);
    assert.ok(['yes', 'no'].includes(argv[i + 1]), `answer must be yes|no, got ${argv[i + 1]}`);
  } finally {
    if (savedScript === undefined) delete process.env.EMBEDDING_HEALTH_SCRIPT;
    else process.env.EMBEDDING_HEALTH_SCRIPT = savedScript;
  }
});
