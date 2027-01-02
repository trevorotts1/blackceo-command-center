/**
 * Audit fix 7 (4): the share kit fields match the engine's contact. prefixed
 * keys (share_kit.py: contact.podcast_share_square, _story, _caption), so
 * Listen, Copy caption and Download images all show on a live episode.
 *
 * Runner: node --import tsx --test tests/unit/audit-fix-7-share-fields.test.ts
 */
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';

const SANDBOX = fs.mkdtempSync('/tmp/cc-AFX-007-share-');
process.env.HOME = path.join(SANDBOX, 'home');
fs.mkdirSync(process.env.HOME, { recursive: true });
process.env.OPENCLAW_PLATFORM = 'mac-mini';
process.env.PODCAST_DB_PATH = path.join(SANDBOX, 'podcast-engine.db');
process.env.PODCAST_VOICE_RULES_PATH = path.join(SANDBOX, 'no-such-rules.json');
process.env.GOHIGHLEVEL_API_KEY = 'test-only-value';

const JOB_ID = 'job_auditfix7_share';
const CONTACT_ID = 'contact_auditfix7_share';
const LOCATION_ID = 'loc_auditfix7_share';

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
  db.prepare('INSERT INTO podcast_jobs VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    JOB_ID,
    'complete',
    'complete',
    'Test Show',
    'Test Host',
    'https://podcast.example/episode/1',
    LOCATION_ID,
  );
  db.close();
}

buildDb(process.env.PODCAST_DB_PATH as string);

const realFetch = globalThis.fetch;

after(() => {
  globalThis.fetch = realFetch;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

describe('share kit fields match the engine contact. prefixed keys', () => {
  it('resolves Listen, Copy caption and Download images from contact.podcast_share_* fields', async () => {
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      if (url.includes(`/locations/${LOCATION_ID}/customFields`)) {
        return Response.json({
          customFields: [
            { id: 'fld_other', fieldKey: 'contact.podcast_survey__story', name: 'Story' },
            { id: 'fld_square', fieldKey: 'contact.podcast_share_square', name: 'Share square' },
            { id: 'fld_story', fieldKey: 'contact.podcast_share_story', name: 'Share story' },
            { id: 'fld_caption', fieldKey: 'contact.podcast_share_caption', name: 'Share caption' },
          ],
        });
      }
      if (url.includes(`/contacts/${CONTACT_ID}`)) {
        return Response.json({
          contact: {
            customFields: [
              { id: 'fld_other', value: 'https://share.example/wrong.png' },
              { id: 'fld_square', value: 'https://share.example/poster-square.png' },
              { id: 'fld_story', value: 'https://share.example/poster-story.png' },
              { id: 'fld_caption', value: 'Listen to this episode.' },
            ],
          },
        });
      }
      return new Response('not found', { status: 404 });
    }) as typeof fetch;

    const { loadGuestProgress } = await import('../../src/components/guest/progress/guest-progress-data');
    const view = await loadGuestProgress(
      { invitationId: 'inv_auditfix7_share', jobId: JOB_ID, contactId: CONTACT_ID, showName: 'Test Show' },
      'rawtoken_auditfix7_share',
    );

    assert.equal(view.live, true);
    assert.equal(view.share.listenUrl, 'https://podcast.example/episode/1');
    assert.equal(view.share.caption, 'Listen to this episode.');
    assert.equal(view.share.squareUrl, 'https://share.example/poster-square.png');
    assert.equal(view.share.storyUrl, 'https://share.example/poster-story.png');
  });
});
