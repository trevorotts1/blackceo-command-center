/**
 * F44/F50 delivery guest set (audit fix AFX-008 item 4).
 *
 * Delivered to all guests counts every included guest, including one with no
 * delivery row yet, matching delivery_tracker.py _guest_contacts_for_job and
 * cmd_summary (included guest speakers, else the job contact, union row
 * contacts). A missing delivery table stays unknown, never zero.
 *
 * Node built-in runner:
 *   node --import tsx --test tests/unit/podcast-delivery-guest-count.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { getJobDeliverySummary, summarizeDeliveries } from '../../src/lib/podcast/queries';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'podcast-afx8-delivery-'));
let seq = 0;

function freshDb(withDeliveries = true): Database.Database {
  seq += 1;
  const db = new Database(path.join(TMP_DIR, `delivery-${seq}.db`));
  db.exec(`
    CREATE TABLE podcast_jobs (
      job_id TEXT PRIMARY KEY,
      contact_id TEXT
    );
    CREATE TABLE podcast_speakers (
      speaker_id TEXT PRIMARY KEY,
      job_id TEXT,
      contact_id TEXT,
      role TEXT,
      included INTEGER
    );
  `);
  if (withDeliveries) {
    db.exec(`
      CREATE TABLE podcast_deliveries (
        delivery_id TEXT PRIMARY KEY,
        job_id TEXT,
        contact_id TEXT,
        channel TEXT,
        state TEXT,
        at TEXT,
        checked_at TEXT
      );
    `);
  }
  return db;
}

test('an included guest with no delivery row yet still counts in the total', () => {
  const db = freshDb();
  try {
    db.prepare('INSERT INTO podcast_jobs (job_id, contact_id) VALUES (?, ?)').run('pj_1', 'contact-owner');
    const speaker = db.prepare(
      'INSERT INTO podcast_speakers (speaker_id, job_id, contact_id, role, included) VALUES (?, ?, ?, ?, ?)'
    );
    speaker.run('sp_1', 'pj_1', 'contact-1', 'guest', 1);
    speaker.run('sp_2', 'pj_1', 'contact-2', 'guest', 1);
    speaker.run('sp_3', 'pj_1', 'contact-3', 'guest', 0);
    db.prepare(
      'INSERT INTO podcast_deliveries (delivery_id, job_id, contact_id, channel, state, at, checked_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    ).run('d_1', 'pj_1', 'contact-1', 'email', 'delivered', '2026-12-01T01:00:00Z', '2026-12-01T01:05:00Z');

    const summary = getJobDeliverySummary(db, 'pj_1');
    assert.equal(summary.status, 'known');
    assert.equal(summary.guestsTotal, 2, 'both included guests count, even without a row');
    assert.equal(summary.guestsReached, 1);
    assert.equal(summary.guestsUnreached, 1);
    const unreached = summary.guests.find((g) => g.contactId === 'contact-2');
    assert.ok(unreached, 'the guest with no row yet is listed');
    assert.equal(unreached.reached, false);
    assert.deepEqual(unreached.channels, []);
    assert.equal(summary.guests.some((g) => g.contactId === 'contact-3'), false, 'excluded guest is not counted');
  } finally {
    db.close();
  }
});

test('with no included guest speakers the job contact is the seed', () => {
  const db = freshDb();
  try {
    db.prepare('INSERT INTO podcast_jobs (job_id, contact_id) VALUES (?, ?)').run('pj_2', 'contact-owner');
    const summary = getJobDeliverySummary(db, 'pj_2');
    assert.equal(summary.guestsTotal, 1, 'the job contact counts even with no delivery row');
    assert.equal(summary.guestsReached, 0);
    assert.equal(summary.guests[0].contactId, 'contact-owner');
  } finally {
    db.close();
  }
});

test('a missing delivery table stays unknown, never zero', () => {
  const db = freshDb(false);
  try {
    db.prepare('INSERT INTO podcast_jobs (job_id, contact_id) VALUES (?, ?)').run('pj_3', 'contact-owner');
    const summary = getJobDeliverySummary(db, 'pj_3');
    assert.equal(summary.status, 'unknown');
    assert.equal(summary.guestsTotal, null);
    assert.equal(summary.guestsReached, null);
  } finally {
    db.close();
  }
});

test('summarizeDeliveries seeds the guest set', () => {
  const summary = summarizeDeliveries([], ['contact-a', 'contact-b']);
  assert.equal(summary.guestsTotal, 2);
  assert.equal(summary.guestsReached, 0);
  assert.equal(summary.guestsUnreached, 2);
});

test.after(() => {
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});
