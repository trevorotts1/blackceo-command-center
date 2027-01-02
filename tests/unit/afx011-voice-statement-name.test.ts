/**
 * AFX-011 fix 6 (F24 step 11 + F34): the voice statement names the guest
 * reading it and the show, never the Roundtable host who submitted the form,
 * and keeps the invitation's show name when the guest has an invitation but
 * no job row yet.
 *
 * Runner: node --import tsx --test tests/unit/afx011-voice-statement-name.test.ts
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';

const laneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-AFX-011-statement-'));
const dbPath = path.join(laneDir, 'podcast-engine.db');
process.env.PODCAST_DB_PATH = dbPath;
process.env.HOME = laneDir;

const db = new Database(dbPath);
db.exec(`
  CREATE TABLE podcast_jobs (
    job_id TEXT PRIMARY KEY, show_name TEXT, host_name TEXT, submitter_first_name TEXT, product TEXT
  );
  CREATE TABLE podcast_job_payloads (job_id TEXT, payload_json TEXT);
  CREATE TABLE podcast_speakers (
    speaker_id TEXT PRIMARY KEY, job_id TEXT, contact_id TEXT, role TEXT, speaker_index INTEGER, display_name TEXT
  );
`);
const job = db.prepare('INSERT INTO podcast_jobs VALUES (?,?,?,?,?)');
job.run('job_roundtable', 'Table Show', 'Hostina Host', 'Hostina', 'roundtable');
job.run('job_duo', 'Duo Show', 'Hostina Host', 'Dana', 'duo');
job.run('job_payload', 'Payload Show', 'Hostina Host', null, 'duo');
const payload = db.prepare('INSERT INTO podcast_job_payloads VALUES (?,?)');
payload.run('job_roundtable', JSON.stringify({ first_name: 'Hostina' }));
payload.run('job_payload', JSON.stringify({ first_name: 'Elena' }));
const speaker = db.prepare('INSERT INTO podcast_speakers VALUES (?,?,?,?,?,?)');
speaker.run('spk_guest_b', 'job_roundtable', 'contact_guest_b', 'guest', 1, 'Maria Anderson');
speaker.run('spk_host', 'job_roundtable', 'contact_host', 'host', 0, 'Hostina Host');
speaker.run('spk_guest_no_job', 'job_not_created', 'contact_guest_d', 'guest', 1, 'Priya Nair');
db.close();

test.after(() => {
  fs.rmSync(laneDir, { recursive: true, force: true });
});

test('a Roundtable guest hears their own first name, never the host submitter', async () => {
  const { readGuestJobProfile } = await import('../../src/lib/guest/show');
  const guestB = readGuestJobProfile('job_roundtable', 'contact_guest_b');
  assert.equal(guestB.firstName, 'Maria');
  assert.equal(guestB.showName, 'Table Show');
  assert.equal(guestB.hostName, 'Hostina Host');

  const guestC = readGuestJobProfile('job_roundtable', 'contact_guest_c');
  assert.equal(guestC.firstName, null, 'the host submitter is never the guest name on a Roundtable job');
  assert.equal(guestC.showName, 'Table Show');

  const noContact = readGuestJobProfile('job_roundtable');
  assert.equal(noContact.firstName, null);
});

test('a Duo guest keeps the submitter or survey first name', async () => {
  const { readGuestJobProfile } = await import('../../src/lib/guest/show');
  assert.equal(readGuestJobProfile('job_duo', 'contact_dana').firstName, 'Dana');
  assert.equal(readGuestJobProfile('job_payload', 'contact_elena').firstName, 'Elena');
});

test('an invitation with no job row yet keeps the guest name and the invitation show name', async () => {
  const { loadGuestShow, readGuestJobProfile } = await import('../../src/lib/guest/show');
  const { voicePermissionStatement } = await import('../../src/lib/guest/voice');

  const profile = readGuestJobProfile('job_not_created', 'contact_guest_d');
  assert.equal(profile.firstName, 'Priya');
  assert.equal(profile.showName, null);

  const previousCwd = process.cwd();
  process.chdir(laneDir);
  let show: Awaited<ReturnType<typeof loadGuestShow>>;
  try {
    show = await loadGuestShow('job_not_created', 'Invitation Show Name');
  } finally {
    process.chdir(previousCwd);
  }
  assert.equal(show.showName, 'Invitation Show Name');
  assert.equal(
    voicePermissionStatement(profile.firstName, show.showName),
    "I'm Priya. I'm 18 or older. I give Invitation Show Name permission to use my recording to generate my voice for up to seven episodes of this show.",
  );

  const pageSource = fs.readFileSync(
    path.join(process.cwd(), 'src', 'app', 'guest', '[token]', 'voice', 'page.tsx'),
    'utf8',
  );
  assert.match(pageSource, /readGuestJobProfile\(invitation\.job_id, invitation\.contact_id\)/);
});
