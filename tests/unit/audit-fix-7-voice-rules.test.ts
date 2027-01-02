/**
 * Audit fix 7 (3): session length, sample length and size, and answer length
 * come from the engine's voice-rules.json through the one lookup in
 * src/lib/guest/voice.ts, with today's SPEC numbers as the fallback.
 *
 * Runner: node --import tsx --test tests/unit/audit-fix-7-voice-rules.test.ts
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const SANDBOX = fs.mkdtempSync('/tmp/cc-AFX-007-rules-');
const HOME = path.join(SANDBOX, 'home');
const DB_DIR = path.join(SANDBOX, 'db');
fs.mkdirSync(HOME, { recursive: true });
fs.mkdirSync(DB_DIR, { recursive: true });
process.env.HOME = HOME;
process.env.OPENCLAW_PLATFORM = 'mac-mini';
process.env.PODCAST_DB_PATH = path.join(DB_DIR, 'podcast-engine.db');
process.env.GUEST_SESSION_SECRET = 'cc-AFX-007-test-session-secret-0123456789';

const MISSING = path.join(SANDBOX, 'no-such-voice-rules.json');
const RULES_PATH = path.join(SANDBOX, 'voice-rules.json');
const DB_RULES_PATH = path.join(DB_DIR, 'voice-rules.json');

fs.writeFileSync(
  RULES_PATH,
  JSON.stringify({
    podcast_engine: {
      voice_rules: {
        guest_session_hours: 3,
        voice_sample_goal_seconds: { min: 25, max: 35 },
        voice_sample_min_usable_seconds: 12,
        voice_sample_max_bytes: 6_000_000,
        local_upload_temp_max_bytes: 100_000_000,
        spoken_answer_max_seconds: 90,
        removal_request_delete_within_hours: 12,
      },
    },
  }),
);

const requireFromTest = createRequire(__filename);

async function fresh<T = Record<string, unknown>>(modulePath: string, tag: string): Promise<T> {
  // tsx runs this file as CommonJS: the query string does not bust the require
  // cache, so drop the module first to read the current env on each case.
  delete requireFromTest.cache[requireFromTest.resolve(path.resolve(path.dirname(__filename), modulePath))];
  return (await import(`${modulePath}?${tag}`)) as T;
}

after(() => {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

describe('guest numbers come from the engine voice-rules.json with SPEC fallbacks', () => {
  it('falls back to today numbers when no voice-rules.json is readable', async () => {
    process.env.PODCAST_VOICE_RULES_PATH = MISSING;
    const voice = await fresh<
      Record<string, number | ((key: string, fallback: number) => number)>
    >('../../src/lib/guest/voice.ts', 'fallback');
    assert.equal(voice.GUEST_VOICE_GOAL_MIN_SECONDS, 20);
    assert.equal(voice.GUEST_VOICE_GOAL_MAX_SECONDS, 30);
    assert.equal(voice.GUEST_VOICE_MIN_USABLE_SECONDS, 10);
    assert.equal(voice.GUEST_VOICE_MAX_BYTES, 8 * 1024 * 1024);
    assert.equal(voice.GUEST_VOICE_TMP_MAX_BYTES, 200 * 1024 * 1024);
    assert.equal(voice.GUEST_VOICE_MAX_RECORD_SECONDS, 120);
    assert.equal(voice.GUEST_VOICE_UPLOADS_PER_HOUR, 5);
    assert.equal((voice.voiceRuleNumber as (k: string, f: number) => number)('removal_request_delete_within_hours', 24), 24);
    const session = await fresh<Record<string, number>>('../../src/lib/guest/session.ts', 'fallback');
    assert.equal(session.GUEST_SESSION_TTL_SECONDS, 2 * 60 * 60);
  });

  it('reads session, sample and answer numbers from voice-rules.json', async () => {
    process.env.PODCAST_VOICE_RULES_PATH = RULES_PATH;
    const voice = await fresh<
      Record<string, number | ((key: string, fallback: number) => number)>
    >('../../src/lib/guest/voice.ts', 'rules');
    assert.equal(voice.GUEST_VOICE_GOAL_MIN_SECONDS, 25);
    assert.equal(voice.GUEST_VOICE_GOAL_MAX_SECONDS, 35);
    assert.equal(voice.GUEST_VOICE_MIN_USABLE_SECONDS, 12);
    assert.equal(voice.GUEST_VOICE_MAX_BYTES, 6_000_000);
    assert.equal(voice.GUEST_VOICE_TMP_MAX_BYTES, 100_000_000);
    assert.equal(voice.GUEST_VOICE_MAX_RECORD_SECONDS, 90);
    assert.equal((voice.voiceRuleNumber as (k: string, f: number) => number)('removal_request_delete_within_hours', 24), 12);
    const session = await fresh<Record<string, number>>('../../src/lib/guest/session.ts', 'rules');
    assert.equal(session.GUEST_SESSION_TTL_SECONDS, 3 * 60 * 60);
  });

  it('finds voice-rules.json beside the job database when the env path is unset', async () => {
    delete process.env.PODCAST_VOICE_RULES_PATH;
    fs.writeFileSync(
      DB_RULES_PATH,
      JSON.stringify({
        podcast_engine: { voice_rules: { voice_sample_goal_seconds: { min: 21, max: 31 } } },
      }),
    );
    try {
      const voice = await fresh<Record<string, number>>('../../src/lib/guest/voice.ts', 'dbrules');
      assert.equal(voice.GUEST_VOICE_GOAL_MIN_SECONDS, 21);
      assert.equal(voice.GUEST_VOICE_GOAL_MAX_SECONDS, 31);
    } finally {
      fs.rmSync(DB_RULES_PATH, { force: true });
    }
  });

  it('the transcribe route returns the spoken answer length from voice-rules.json', async () => {
    process.env.PODCAST_VOICE_RULES_PATH = RULES_PATH;
    const { GET } = await import('../../src/app/api/guest/answers/transcribe/route');
    const { signGuestSession } = await import('../../src/lib/guest/session');
    const { NextRequest } = await import('next/server');
    const value = signGuestSession('inv_auditfix7_rules') as string;
    const res = await GET(
      new NextRequest('http://localhost/api/guest/answers/transcribe', {
        headers: { cookie: `pg_api_session=${value}` },
      }),
    );
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { maxSeconds?: number }).maxSeconds, 90);
    const refused = await GET(new NextRequest('http://localhost/api/guest/answers/transcribe'));
    assert.equal(refused.status, 401);
  });
});
