/**
 * Audit fix 22 (4): when a guest's saved or finished notice could not be
 * stored, the guest sees a plain message and can try again, and answers
 * already saved are never lost or asked for again.
 *
 * The answers route refuses only after the answer file is written, so a retry
 * re-sends the same answer and the file keeps every saved answer. The guest
 * questions page shows a plain Try again message instead of moving on when
 * interview_finished could not be stored.
 *
 * Runner: node --import tsx --test tests/unit/audit-fix-22-notice-saved.test.ts
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const SANDBOX = fs.mkdtempSync('/tmp/cc-AFX-022-notice-');
process.env.HOME = path.join(SANDBOX, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });
process.env.OPENCLAW_PLATFORM = 'mac-mini';
process.env.PODCAST_DB_PATH = path.join(SANDBOX, 'podcast-engine.db');
process.env.PODCAST_VOICE_RULES_PATH = path.join(SANDBOX, 'no-rules.json');
process.env.GUEST_SESSION_SECRET = 'cc-AFX-022-test-session-secret-0123456789';
delete process.env.OPENCLAW_GATEWAY_URL;
delete process.env.PODCAST_INTAKE_HOOK_SECRET;

const EVENTS_DIR = path.join(SANDBOX, 'events');
const ANSWERS_FILE = path.join(SANDBOX, 'guest-answers', 'inv_auditfix22_note.json');
const INVITATION_ID = 'inv_auditfix22_note';
const JOB_ID = 'job_auditfix22_note';
const CONTACT_ID = 'contact_auditfix22_note';

function future(hours: number): string {
  return new Date(Date.now() + hours * 3600_000).toISOString();
}

function buildDb(dbPath: string): void {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE podcast_invitations (
      invitation_id TEXT PRIMARY KEY, job_id TEXT, contact_id TEXT, show_name TEXT, product TEXT,
      purpose TEXT, token_hash TEXT, token_expires_at TEXT, state TEXT,
      question_set_version TEXT, created_at TEXT, updated_at TEXT
    );
  `);
  db.prepare('INSERT INTO podcast_invitations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    INVITATION_ID,
    JOB_ID,
    CONTACT_ID,
    'Test Show',
    'duo',
    'interview',
    'hash_auditfix22_note_not_a_token',
    future(24),
    'opened',
    null,
    future(-1),
    future(-1),
  );
  db.close();
}

buildDb(process.env.PODCAST_DB_PATH as string);

function blockEventsDir(): void {
  fs.rmSync(EVENTS_DIR, { recursive: true, force: true });
  fs.writeFileSync(EVENTS_DIR, 'a file where the events folder should be');
}

function unblockEventsDir(): void {
  fs.rmSync(EVENTS_DIR, { recursive: true, force: true });
}

function savedEvents(): Array<Record<string, unknown>> {
  if (!fs.existsSync(EVENTS_DIR)) return [];
  return fs
    .readdirSync(EVENTS_DIR)
    .filter((name) => name.startsWith('ge_') && name.endsWith('.json'))
    .map((name) => JSON.parse(fs.readFileSync(path.join(EVENTS_DIR, name), 'utf8')) as Record<string, unknown>);
}

async function postAnswer(questionId: string, answer: string) {
  const { POST } = await import('../../src/app/api/guest/answers/route');
  const { signGuestSession } = await import('../../src/lib/guest/session');
  const { NextRequest } = await import('next/server');
  const req = new NextRequest('http://localhost/api/guest/answers', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: `pg_api_session=${signGuestSession(INVITATION_ID) as string}`,
    },
    body: JSON.stringify({ questionId, answer }),
  });
  return POST(req);
}

after(() => {
  unblockEventsDir();
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

describe('guest answers notice failure', () => {
  it('keeps saved answers and lets the guest retry when answers_saved could not be stored', async () => {
    const { loadGuestQuestionContext } = await import('../../src/components/guest/questions/question-context');
    const context = loadGuestQuestionContext({
      invitation_id: INVITATION_ID,
      job_id: JOB_ID,
      contact_id: CONTACT_ID,
      product: 'duo',
    });
    const first = context.questions[0];
    const second = context.questions[1];
    assert.ok(first && second, 'the guest question set has at least two questions');

    // First answer: event stored normally.
    unblockEventsDir();
    const firstRes = await postAnswer(first.id, 'first saved answer');
    assert.equal(firstRes.status, 200);

    // Second answer: the answer file is written, the event file is not.
    blockEventsDir();
    const failedRes = await postAnswer(second.id, 'second saved answer');
    assert.equal(failedRes.status, 503);
    const failedBody = (await failedRes.json()) as { ok?: boolean; error?: string };
    assert.equal(failedBody.ok, false);
    assert.equal(failedBody.error, 'event_failed');

    // Nothing already saved is lost, and a later visit skips both questions.
    const stored = JSON.parse(fs.readFileSync(ANSWERS_FILE, 'utf8')) as {
      answers: Array<{ question_id: string; answer: string }>;
    };
    const byQuestion = new Map(stored.answers.map((a) => [a.question_id, a.answer]));
    assert.equal(byQuestion.get(first.id), 'first saved answer');
    assert.equal(byQuestion.get(second.id), 'second saved answer');

    // Retry the same answer once the event store works: saved once, event stored.
    unblockEventsDir();
    const retryRes = await postAnswer(second.id, 'second saved answer');
    assert.equal(retryRes.status, 200);
    const retryBody = (await retryRes.json()) as { ok?: boolean; saved?: { answeredCount?: number } };
    assert.equal(retryBody.ok, true);
    assert.equal(retryBody.saved?.answeredCount, 2);
    const finalStored = JSON.parse(fs.readFileSync(ANSWERS_FILE, 'utf8')) as {
      answers: Array<{ question_id: string }>;
    };
    assert.equal(finalStored.answers.filter((a) => a.question_id === second.id).length, 1);
    const events = savedEvents();
    assert.ok(
      events.some(
        (ev) =>
          ev.event === 'answers_saved' &&
          (ev.data as { question_id?: string } | undefined)?.question_id === second.id,
      ),
    );
  });

  it('shows a plain message and a Try again link when interview_finished could not be stored', () => {
    const source = fs.readFileSync(
      path.join(process.cwd(), 'src', 'app', 'guest', '[token]', 'questions', 'page.tsx'),
      'utf8',
    );
    assert.equal(source.includes('a failed post stays for the sweep'), false);
    assert.ok(source.includes('return <FinishNotStored questionsHref={`/guest/${linkToken}/questions`} />;'));
    assert.ok(source.includes('We could not finish your interview just now'));
    assert.ok(source.includes('Your answers and your recording are saved. Please try again.'));
    assert.ok(source.includes('>Try again<') || source.includes('Try again\n'));
  });
});
