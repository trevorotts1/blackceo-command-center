/**
 * Audit fix 7 (5): the receipt page never shows an earlier episode's recording
 * or deletion date for a returning guest. The sample comes only from this
 * job's own guest speaker row, never from a contact-wide lookup.
 *
 * Runner: node --import tsx --test tests/unit/audit-fix-7-receipt-sample.test.ts
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const SANDBOX = fs.mkdtempSync('/tmp/cc-AFX-007-sample-');
process.env.HOME = path.join(SANDBOX, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });
process.env.OPENCLAW_PLATFORM = 'mac-mini';
process.env.PODCAST_DB_PATH = path.join(SANDBOX, 'podcast-engine.db');
process.env.PODCAST_VOICE_RULES_PATH = path.join(SANDBOX, 'no-such-rules.json');
delete process.env.GOHIGHLEVEL_API_KEY;

const RETURNING = 'contact_auditfix7_returning';
const LINKED = 'contact_auditfix7_linked';
const LINKED_DELETED = 'contact_auditfix7_deleted';

function buildDb(dbPath: string): void {
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE podcast_jobs (
      job_id TEXT PRIMARY KEY, status TEXT, resume_stage TEXT, show_name TEXT, host_name TEXT,
      podbean_permalink TEXT, location_id TEXT
    );
    CREATE TABLE podcast_speakers (
      speaker_id TEXT PRIMARY KEY, job_id TEXT, contact_id TEXT, role TEXT, speaker_index INTEGER,
      sample_id TEXT, answers_state TEXT, sample_state TEXT
    );
    CREATE TABLE podcast_voice_samples (
      sample_id TEXT PRIMARY KEY, contact_id TEXT, state TEXT, expires_at TEXT,
      delete_due_at TEXT, deleted_at TEXT, uploaded_at TEXT
    );
  `);
  const job = db.prepare('INSERT INTO podcast_jobs VALUES (?, ?, ?, ?, ?, ?, ?)');
  job.run('job_auditfix7_returning', 'producing_audio', 'producing_audio', 'Test Show', 'Test Host', null, null);
  job.run('job_auditfix7_nospeaker', 'producing_audio', 'producing_audio', 'Test Show', 'Test Host', null, null);
  job.run('job_auditfix7_linked', 'producing_audio', 'producing_audio', 'Test Show', 'Test Host', null, null);
  job.run('job_auditfix7_deleted', 'producing_audio', 'producing_audio', 'Test Show', 'Test Host', null, null);

  const speaker = db.prepare('INSERT INTO podcast_speakers VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  // Returning guest: this job's speaker row has no sample_id yet.
  speaker.run('spk_auditfix7_returning', 'job_auditfix7_returning', RETURNING, 'guest', 0, null, 'saved', 'uploaded');
  speaker.run('spk_auditfix7_linked', 'job_auditfix7_linked', LINKED, 'guest', 0, 'smp_auditfix7_linked', 'saved', 'ready');
  speaker.run('spk_auditfix7_deleted', 'job_auditfix7_deleted', LINKED_DELETED, 'guest', 0, 'smp_auditfix7_deleted', 'saved', 'ready');

  const sample = db.prepare('INSERT INTO podcast_voice_samples VALUES (?, ?, ?, ?, ?, ?, ?)');
  // Earlier episode's sample for the returning guest, already deleted.
  sample.run('smp_auditfix7_earlier', RETURNING, 'deleted', '2026-11-30T00:00:00Z', '2026-12-01T12:00:00Z', '2026-12-01T10:00:00Z', '2026-11-15T00:00:00Z');
  sample.run('smp_auditfix7_linked', LINKED, 'delete_requested', '2027-01-10T00:00:00Z', '2027-01-02T00:00:00Z', null, '2027-01-01T00:00:00Z');
  sample.run('smp_auditfix7_deleted', LINKED_DELETED, 'deleted', '2027-01-10T00:00:00Z', '2027-01-02T00:00:00Z', '2027-01-01T18:00:00Z', '2027-01-01T00:00:00Z');
  db.close();
}

buildDb(process.env.PODCAST_DB_PATH as string);

after(() => {
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

describe('receipt page never shows an earlier episode recording or deletion date', () => {
  it('shows no deletion when the returning guest has no sample linked to this job yet', async () => {
    const { loadGuestProgress, readGuestLinkOutcome, readVoiceDeleteContext } = await import(
      '../../src/components/guest/progress/guest-progress-data'
    );
    const inv = {
      invitationId: 'inv_auditfix7_returning',
      jobId: 'job_auditfix7_returning',
      contactId: RETURNING,
      showName: 'Test Show',
    };
    const view = await loadGuestProgress(inv, 'rawtoken_auditfix7_returning');
    assert.equal(view.deletion.status, 'none');
    assert.equal(view.deletion.dueAt, null);
    assert.equal(view.deletion.deletedAt, null);
    assert.equal(view.finished, false);

    const closed = readGuestLinkOutcome(inv);
    assert.equal(closed.deletion.status, 'none');
    assert.equal(closed.deletion.deletedAt, null);

    const ctx = readVoiceDeleteContext(inv);
    assert.equal(ctx.alreadyDeleted, false);
    assert.equal(ctx.alreadyRequested, false);
    assert.equal(ctx.sampleId, null);
  });

  it('shows no deletion when the returning guest has no guest speaker row on this job', async () => {
    const { loadGuestProgress } = await import('../../src/components/guest/progress/guest-progress-data');
    const view = await loadGuestProgress(
      {
        invitationId: 'inv_auditfix7_nospeaker',
        jobId: 'job_auditfix7_nospeaker',
        contactId: RETURNING,
        showName: 'Test Show',
      },
      'rawtoken_auditfix7_nospeaker',
    );
    assert.equal(view.deletion.status, 'none');
    assert.equal(view.deletion.dueAt, null);
    assert.equal(view.deletion.deletedAt, null);
  });

  it('still shows the deletion receipt for the sample linked to this job', async () => {
    const { loadGuestProgress } = await import('../../src/components/guest/progress/guest-progress-data');
    const requested = await loadGuestProgress(
      {
        invitationId: 'inv_auditfix7_linked',
        jobId: 'job_auditfix7_linked',
        contactId: LINKED,
        showName: 'Test Show',
      },
      'rawtoken_auditfix7_linked',
    );
    assert.equal(requested.deletion.status, 'requested');
    assert.equal(requested.deletion.dueAt, '2027-01-02T00:00:00Z');

    const deleted = await loadGuestProgress(
      {
        invitationId: 'inv_auditfix7_deleted',
        jobId: 'job_auditfix7_deleted',
        contactId: LINKED_DELETED,
        showName: 'Test Show',
      },
      'rawtoken_auditfix7_deleted',
    );
    assert.equal(deleted.deletion.status, 'deleted');
    assert.equal(deleted.deletion.deletedAt, '2027-01-01T18:00:00Z');
  });
});
