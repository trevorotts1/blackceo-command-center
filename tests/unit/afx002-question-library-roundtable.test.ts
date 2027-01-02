/**
 * AFX-002 fix 1 (F56 joins F34): the question library gains the fixed
 * Roundtable set with F34's three ids and texts, the host can record a clip
 * for each one, and getQuestionSetForInvitation picks that set when the
 * invitation's product is roundtable. Duo sets and already pinned versions
 * keep working unchanged.
 *
 * Runs with the repo's standard unit runner:
 *   node --import tsx --test tests/unit/afx002-question-library-roundtable.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const laneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-afx002-ql-'));
const dbPath = path.join(laneDir, 'podcast-engine.db');
process.env.PODCAST_DB_PATH = dbPath;
process.env.OWNER_NOTIFY_TELEGRAM_DISABLED = '1';

const db = new Database(dbPath);
db.exec(`
  CREATE TABLE podcast_invitations (
    invitation_id TEXT PRIMARY KEY,
    job_id TEXT,
    contact_id TEXT,
    product TEXT,
    question_set_version TEXT
  )
`);
db.close();

let lib: typeof import('../../src/lib/podcast/question-library');
async function loadLib() {
  if (!lib) lib = await import('../../src/lib/podcast/question-library');
  return lib;
}

function pinInvitation(id: string, product: string, version: string) {
  const w = new Database(dbPath);
  w.prepare(
    'INSERT INTO podcast_invitations (invitation_id, job_id, contact_id, product, question_set_version) VALUES (?,?,?,?,?)'
  ).run(id, 'job_' + id, 'contact_' + id, product, version);
  w.close();
}

const RT_IDS = ['what_you_believe', 'what_made_you_believe_it', 'what_people_do_next'];
const RT_TEXTS = [
  'What do you believe about this?',
  'What happened in your life that made you believe it?',
  'What do you want people to do next?',
];

test.after(() => {
  fs.rmSync(laneDir, { recursive: true, force: true });
});

test('the library exposes the fixed Roundtable set with the F34 ids and texts', async () => {
  const ql = await loadLib();
  const result = ql.getQuestionLibraryState();
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(
    result.state.sets.map((s) => s.key),
    ['counter_intuitive', 'vulnerable', 'provocative', 'passionate', 'roundtable']
  );
  const rt = result.state.sets.find((s) => s.key === 'roundtable');
  assert.ok(rt, 'Roundtable set must be present');
  assert.deepEqual(rt?.questions.map((q) => q.id), RT_IDS);
  assert.deepEqual(rt?.questions.map((q) => q.text), RT_TEXTS);
  assert.equal(result.state.selectedSet, 'counter_intuitive', 'Roundtable is never a Duo choice');
});

test('the host records a clip for each Roundtable question and a Roundtable invitation reads them by pinned version', async () => {
  const ql = await loadLib();

  const c1 = ql.saveQuestionClip({
    setKey: 'roundtable',
    questionId: 'what_you_believe',
    bytes: new Uint8Array([1, 2, 3, 4]),
    mime: 'audio/webm',
    captions: RT_TEXTS[0],
  });
  assert.equal(c1.ok, true);
  if (!c1.ok) return;
  assert.equal(c1.version, 1);
  assert.equal(c1.usable, true);

  // Recorded without captions: stored pending, not usable yet.
  const c2 = ql.saveQuestionClip({
    setKey: 'roundtable',
    questionId: 'what_made_you_believe_it',
    bytes: new Uint8Array([5, 6, 7, 8]),
    mime: 'audio/webm',
    captions: null,
  });
  assert.equal(c2.ok, true);
  if (!c2.ok) return;
  assert.equal(c2.version, 2);
  assert.equal(c2.usable, false);

  const captioned = ql.saveClipCaptions({ clipId: c2.clipId, captions: RT_TEXTS[1] });
  assert.equal(captioned.ok, true);
  if (!captioned.ok) return;
  assert.equal(captioned.version, 3);

  const c3 = ql.saveQuestionClip({
    setKey: 'roundtable',
    questionId: 'what_people_do_next',
    bytes: new Uint8Array([9, 10, 11, 12]),
    mime: 'audio/webm',
    captions: RT_TEXTS[2],
  });
  assert.equal(c3.ok, true);
  if (!c3.ok) return;
  assert.equal(c3.version, 4);

  pinInvitation('inv_rt_v1', 'roundtable', '1');
  pinInvitation('inv_rt_v3', 'roundtable', '3');

  // Version 1 pinned: only the first Roundtable question had a clip then.
  const atV1 = ql.getQuestionSetForInvitation('inv_rt_v1');
  assert.equal(atV1.version, 1);
  assert.equal(atV1.questionSet?.set, 'roundtable');
  assert.deepEqual(atV1.questionSet?.questions.map((q) => q.id), RT_IDS);
  assert.deepEqual(atV1.questionSet?.questions.map((q) => q.text), RT_TEXTS);
  assert.equal(atV1.questionSet?.questions[0].clipId, c1.clipId);
  assert.equal(atV1.questionSet?.questions[0].captions, RT_TEXTS[0]);
  assert.equal(
    atV1.questionSet?.questions[0].clipUrl,
    `/api/podcast/questions/clips/${c1.clipId}`
  );
  assert.equal(atV1.questionSet?.questions[1].clipId, null);
  assert.equal(atV1.questionSet?.questions[2].clipId, null);

  // Version 3 pinned: the second clip became usable once its captions were added.
  const atV3 = ql.getQuestionSetForInvitation('inv_rt_v3');
  assert.equal(atV3.version, 3);
  assert.equal(atV3.questionSet?.questions[1].clipId, c2.clipId);
  assert.equal(atV3.questionSet?.questions[1].captions, RT_TEXTS[1]);

  // The guest clip bytes resolve for a Roundtable clip.
  const bytes = ql.readQuestionClipBytes(c2.clipId);
  assert.equal(bytes.ok, true);
  if (bytes.ok) assert.deepEqual(Array.from(bytes.bytes), [5, 6, 7, 8]);
});

test('Duo sets and already pinned versions keep working unchanged', async () => {
  const ql = await loadLib();

  const duo = ql.saveDuoSetChoice('vulnerable');
  assert.equal(duo.ok, true);
  if (!duo.ok) return;
  assert.equal(duo.version, 5);

  const notADuoChoice = ql.saveDuoSetChoice('roundtable');
  assert.equal(notADuoChoice.ok, false);

  pinInvitation('inv_duo_v5', 'duo', '5');
  const withStyle = ql.getQuestionSetForInvitation('inv_duo_v5', 'provocative');
  assert.equal(withStyle.questionSet?.set, 'provocative');
  assert.deepEqual(
    withStyle.questionSet?.questions.map((q) => q.id),
    ['not_true', 'how_you_know', 'do_instead', 'pushback', 'turning_point']
  );
  const noStyle = ql.getQuestionSetForInvitation('inv_duo_v5');
  assert.equal(noStyle.questionSet?.set, 'vulnerable', 'Duo falls back to the host chosen set');

  // A version file written before the Roundtable set existed: Duo reads the
  // same stored questions, and a pinned Roundtable invitation gets the three
  // fixed questions with no clip.
  const versionsDir = path.join(laneDir, 'question-library', 'versions');
  fs.mkdirSync(versionsDir, { recursive: true });
  fs.writeFileSync(
    path.join(versionsDir, 'v6.json'),
    JSON.stringify({
      version: 6,
      created_at: '2027-01-01T00:00:00.000Z',
      selected_set: 'counter_intuitive',
      sets: {
        counter_intuitive: {
          key: 'counter_intuitive',
          label: 'Counter-intuitive',
          questions: [
            { id: 'what_is_true', text: 'What do most people get wrong about your topic? Tell us what is true.', clip: null },
            { id: 'first_saw_it', text: 'When did you first see that for yourself?', clip: null },
            { id: 'do_differently', text: 'What do you want people to do differently after they hear you?', clip: null },
            { id: 'turning_point', text: 'Can you take me back to the moment that changed things?', clip: null },
          ],
        },
      },
    })
  );
  pinInvitation('inv_rt_v6', 'roundtable', '6');
  pinInvitation('inv_duo_v6', 'duo', '6');

  const oldDuo = ql.getQuestionSetForInvitation('inv_duo_v6', 'counter_intuitive');
  assert.equal(oldDuo.questionSet?.set, 'counter_intuitive');
  assert.deepEqual(
    oldDuo.questionSet?.questions.map((q) => q.id),
    ['what_is_true', 'first_saw_it', 'do_differently', 'turning_point']
  );

  const oldRoundtable = ql.getQuestionSetForInvitation('inv_rt_v6');
  assert.equal(oldRoundtable.version, 6);
  assert.equal(oldRoundtable.questionSet?.set, 'roundtable');
  assert.deepEqual(oldRoundtable.questionSet?.questions.map((q) => q.id), RT_IDS);
  assert.deepEqual(oldRoundtable.questionSet?.questions.map((q) => q.text), RT_TEXTS);
  assert.ok(oldRoundtable.questionSet?.questions.every((q) => q.clipId === null));
});
