/**
 * AFX-011 fix 8 (F24 home + F52/F34 question sets): the guest home shows the
 * total from the guest's real question set (four for a Duo bank with the
 * follow-up, three for Roundtable), not a hard-coded three before the first
 * answer is saved.
 *
 * Runner: node --import tsx --test tests/unit/afx011-home-question-total.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const laneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-AFX-011-total-'));
const dbPath = path.join(laneDir, 'podcast-engine.db');
process.env.PODCAST_DB_PATH = dbPath;
process.env.HOME = laneDir;

const db = new Database(dbPath);
db.exec(`
  CREATE TABLE podcast_jobs (job_id TEXT PRIMARY KEY, style TEXT, show_name TEXT, host_name TEXT);
  CREATE TABLE podcast_job_payloads (job_id TEXT, payload_json TEXT);
  CREATE TABLE podcast_invitations (
    invitation_id TEXT PRIMARY KEY, job_id TEXT, contact_id TEXT, show_name TEXT, product TEXT,
    purpose TEXT, token_hash TEXT, token_expires_at TEXT, state TEXT, question_set_version TEXT,
    created_at TEXT, updated_at TEXT
  );
`);
const job = db.prepare('INSERT INTO podcast_jobs VALUES (?,?,?,?)');
job.run('job_duo_home', 'counter_intuitive', 'Duo Show', 'Host');
job.run('job_rt_home', 'counter_intuitive', 'Table Show', 'Host');
const inv = db.prepare('INSERT INTO podcast_invitations VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
inv.run('inv_duo_home', 'job_duo_home', 'contact_duo', 'Duo Show', 'duo', 'interview', 'h1', '2099-01-01T00:00:00Z', 'opened', null, '2027-01-01 00:00:00', '2027-01-01 00:00:00');
inv.run('inv_rt_home', 'job_rt_home', 'contact_rt', 'Table Show', 'roundtable', 'interview', 'h2', '2099-01-01T00:00:00Z', 'opened', null, '2027-01-01 00:00:00', '2027-01-01 00:00:00');
db.close();

const answersDir = path.join(laneDir, 'guest-answers');
fs.mkdirSync(answersDir, { recursive: true });

test.after(() => {
  fs.rmSync(laneDir, { recursive: true, force: true });
});

test('no answers file yet reports the real question-set total', async () => {
  const { readGuestAnswersProgress } = await import('../../src/lib/guest/state');
  assert.deepEqual(readGuestAnswersProgress('inv_no_file_yet', 4), { answered: 0, total: 4 });
  assert.deepEqual(readGuestAnswersProgress('inv_no_file_yet', 5), { answered: 0, total: 5 });
  assert.deepEqual(readGuestAnswersProgress('inv_no_file_yet', 0), { answered: 0, total: 3 });
  assert.deepEqual(readGuestAnswersProgress('inv_no_file_yet'), { answered: 0, total: 3 });
});

test('a saved answers file keeps its own count and falls back to the real total', async () => {
  const { readGuestAnswersProgress } = await import('../../src/lib/guest/state');
  fs.writeFileSync(
    path.join(answersDir, 'inv_saved_two.json'),
    JSON.stringify({
      invitation_id: 'inv_saved_two',
      job_id: 'job_duo_home',
      contact_id: 'contact_duo',
      product: 'duo',
      question_set_version: 'duo-default-1',
      total_questions: 4,
      pronunciation_hint: null,
      answers: [
        { question_id: 'first_saw_it', question: 'Q', answer: 'A', saved_at: '' },
        { question_id: 'do_differently', question: 'Q', answer: 'B', saved_at: '' },
      ],
      updated_at: '',
    }),
  );
  assert.deepEqual(readGuestAnswersProgress('inv_saved_two', 5), { answered: 2, total: 4 });

  fs.writeFileSync(
    path.join(answersDir, 'inv_saved_no_total.json'),
    JSON.stringify({
      invitation_id: 'inv_saved_no_total',
      answers: [{ question_id: 'first_saw_it', question: 'Q', answer: 'A', saved_at: '' }],
    }),
  );
  assert.deepEqual(readGuestAnswersProgress('inv_saved_no_total', 4), { answered: 1, total: 4 });
});

test('the home total comes from the question context for Duo and Roundtable', async () => {
  const { loadGuestQuestionContext } = await import(
    '../../src/components/guest/questions/question-context'
  );
  const { readGuestAnswersProgress } = await import('../../src/lib/guest/state');

  const duo = loadGuestQuestionContext({
    invitation_id: 'inv_duo_home',
    job_id: 'job_duo_home',
    contact_id: 'contact_duo',
    product: 'duo',
  });
  assert.equal(duo.questions.length, 4, 'the Duo bank plus its follow-up');
  assert.equal(readGuestAnswersProgress('inv_duo_home', duo.questions.length).total, 4);

  const roundtable = loadGuestQuestionContext({
    invitation_id: 'inv_rt_home',
    job_id: 'job_rt_home',
    contact_id: 'contact_rt',
    product: 'roundtable',
  });
  assert.equal(roundtable.questions.length, 3);
  assert.equal(readGuestAnswersProgress('inv_rt_home', roundtable.questions.length).total, 3);

  const homeSource = fs.readFileSync(
    path.join(process.cwd(), 'src', 'app', 'guest', '[token]', 'page.tsx'),
    'utf8',
  );
  assert.match(homeSource, /readGuestAnswersProgress\(invitation\.invitation_id, questionContext\.questions\.length\)/);
});
