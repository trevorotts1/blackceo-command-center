/**
 * AFX-011 fix 9 (F34 steps 2 and 4, F24 voice page): a Roundtable guest keeps
 * the host's main question and the group deadline in view on the voice page,
 * the same group panel the question screens show.
 *
 * Runner: node --import tsx --test tests/unit/afx011-voice-page-roundtable.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const laneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-AFX-011-group-'));
const dbPath = path.join(laneDir, 'podcast-engine.db');
process.env.PODCAST_DB_PATH = dbPath;
process.env.HOME = laneDir;

const db = new Database(dbPath);
db.exec(`
  CREATE TABLE podcast_jobs (job_id TEXT PRIMARY KEY, style TEXT, show_name TEXT, host_name TEXT);
  CREATE TABLE podcast_job_payloads (job_id TEXT, payload_json TEXT);
  CREATE TABLE podcast_groups (
    group_id TEXT PRIMARY KEY, job_id TEXT, main_question TEXT, deadline_at TEXT, created_at TEXT
  );
  CREATE TABLE podcast_invitations (
    invitation_id TEXT PRIMARY KEY, job_id TEXT, contact_id TEXT, show_name TEXT, product TEXT,
    purpose TEXT, token_hash TEXT, token_expires_at TEXT, state TEXT, question_set_version TEXT,
    created_at TEXT, updated_at TEXT
  );
`);
const job = db.prepare('INSERT INTO podcast_jobs VALUES (?,?,?,?)');
job.run('job_group_voice', 'counter_intuitive', 'Table Show', 'Host');
job.run('job_duo_voice', 'counter_intuitive', 'Duo Show', 'Host');
const group = db.prepare('INSERT INTO podcast_groups VALUES (?,?,?,?,?)');
group.run('grp_1', 'job_group_voice', 'What changed your mind about your work?', '2027-01-05 15:00:00', '2027-01-01 00:00:00');
const inv = db.prepare('INSERT INTO podcast_invitations VALUES (?,?,?,?,?,?,?,?,?,?,?,?)');
inv.run('inv_group_voice', 'job_group_voice', 'contact_group', 'Table Show', 'roundtable', 'interview', 'h1', '2099-01-01T00:00:00Z', 'opened', null, '2027-01-01 00:00:00', '2027-01-01 00:00:00');
inv.run('inv_duo_voice', 'job_duo_voice', 'contact_duo', 'Duo Show', 'duo', 'interview', 'h2', '2099-01-01T00:00:00Z', 'opened', null, '2027-01-01 00:00:00', '2027-01-01 00:00:00');
db.close();

test.after(() => {
  fs.rmSync(laneDir, { recursive: true, force: true });
});

test('the voice page reads the Roundtable main question and deadline for a group guest', async () => {
  const { loadGuestQuestionContext } = await import(
    '../../src/components/guest/questions/question-context'
  );
  const group = loadGuestQuestionContext({
    invitation_id: 'inv_group_voice',
    job_id: 'job_group_voice',
    contact_id: 'contact_group',
    product: 'roundtable',
  });
  assert.equal(group.isRoundtable, true);
  assert.equal(group.roundtableMainQuestion, 'What changed your mind about your work?');
  assert.equal(group.roundtableDeadlineIso, '2027-01-05T15:00:00.000Z');

  const duo = loadGuestQuestionContext({
    invitation_id: 'inv_duo_voice',
    job_id: 'job_duo_voice',
    contact_id: 'contact_duo',
    product: 'duo',
  });
  assert.equal(duo.isRoundtable, false);
  assert.equal(duo.roundtableMainQuestion, null);
  assert.equal(duo.roundtableDeadlineIso, null);
});

test('the voice page renders the same group panel for Roundtable guests only', () => {
  const pageSource = fs.readFileSync(
    path.join(process.cwd(), 'src', 'app', 'guest', '[token]', 'voice', 'page.tsx'),
    'utf8',
  );
  assert.match(pageSource, /loadGuestQuestionContext\(invitation\)/);
  assert.match(pageSource, /\{context\.isRoundtable \? \(/);
  assert.match(pageSource, /\{ROUNDTABLE_PRODUCT_NAME\}/);
  assert.match(pageSource, /context\.roundtableMainQuestion/);
  assert.match(pageSource, /<GuestLocalTime iso=\{context\.roundtableDeadlineIso\} \/>/);
  assert.match(pageSource, /Your host asks:/);
  assert.match(pageSource, /Please finish by/);
});
