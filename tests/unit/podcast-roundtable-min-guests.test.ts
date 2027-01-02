/**
 * F55 Roundtable Start now minimum (audit fix AFX-008 item 7).
 *
 * Start now uses the same minimum as the engine: the group's own min_guests
 * or the engine's launch minimum from config/voice-rules.json
 * (roundtable_min_guests), whichever is higher (group_record.py
 * _required_ready_guests).
 *
 * Node built-in runner:
 *   node --import tsx --test tests/unit/podcast-roundtable-min-guests.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { buildRoundtableView, checkRoundtableAction } from '../../src/app/api/podcast/roundtable/_lib/roster';
import type { PodcastJobRow } from '../../src/lib/podcast/types';

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'podcast-afx8-roundtable-'));
const FAKE_HOME = path.join(TMP_DIR, 'home');
const SKILL_DIR = path.join(FAKE_HOME, '.openclaw', 'skills', '58-podcast-production-engine');
const OLD_HOME = process.env.HOME;
const OLD_USERPROFILE = process.env.USERPROFILE;
const OLD_PLATFORM = process.env.OPENCLAW_PLATFORM;
process.env.HOME = FAKE_HOME;
process.env.USERPROFILE = FAKE_HOME;
process.env.OPENCLAW_PLATFORM = 'mac-mini';

function writeEngineConfig(minGuests: number): void {
  fs.mkdirSync(path.join(SKILL_DIR, 'config'), { recursive: true });
  fs.writeFileSync(path.join(SKILL_DIR, 'config', 'capability-manifest.json'), '{}');
  fs.writeFileSync(
    path.join(SKILL_DIR, 'config', 'voice-rules.json'),
    JSON.stringify({ podcast_engine: { voice_rules: { roundtable_min_guests: minGuests } } })
  );
}

let seq = 0;

function buildDb(rowMinGuests: number, readyGuests: number): Database.Database {
  seq += 1;
  const db = new Database(path.join(TMP_DIR, `roundtable-${seq}.db`));
  db.exec(`
    CREATE TABLE podcast_groups (
      group_id TEXT PRIMARY KEY,
      job_id TEXT,
      topic TEXT,
      main_question TEXT,
      host_contact_id TEXT,
      deadline_at TEXT,
      min_guests INTEGER,
      max_guests INTEGER,
      state TEXT,
      cast_frozen_at TEXT,
      created_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE podcast_speakers (
      speaker_id TEXT PRIMARY KEY,
      job_id TEXT,
      contact_id TEXT,
      speaker_index INTEGER,
      role TEXT,
      display_name TEXT,
      sample_id TEXT,
      answers_state TEXT,
      sample_state TEXT,
      included INTEGER,
      created_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE podcast_invitations (
      invitation_id TEXT PRIMARY KEY,
      job_id TEXT,
      contact_id TEXT,
      show_name TEXT,
      product TEXT,
      purpose TEXT,
      state TEXT,
      question_set_version TEXT,
      reminder_count INTEGER,
      last_sent_at TEXT,
      token_expires_at TEXT,
      created_at TEXT,
      updated_at TEXT
    );
    CREATE TABLE podcast_deliveries (
      delivery_id TEXT PRIMARY KEY,
      job_id TEXT,
      contact_id TEXT,
      channel TEXT,
      message_ref TEXT,
      state TEXT,
      at TEXT,
      checked_at TEXT
    );
  `);
  db.prepare(
    'INSERT INTO podcast_groups (group_id, job_id, topic, min_guests, max_guests, state, created_at, updated_at) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
  ).run('grp_1', 'pj_rt', 'Topic', rowMinGuests, 4, 'open', '2026-12-01 00:00:00', '2026-12-01 00:00:00');
  const speaker = db.prepare(
    'INSERT INTO podcast_speakers (speaker_id, job_id, contact_id, speaker_index, role, display_name, answers_state, sample_state, included) ' +
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'
  );
  for (let i = 1; i <= readyGuests; i += 1) {
    speaker.run(`sp_${i}`, 'pj_rt', `contact-${i}`, i, 'guest', `Guest ${i}`, 'finished', 'ready', 1);
  }
  return db;
}

const JOB = { job_id: 'pj_rt', show_name: 'Show', status: 'queued_credit_out' } as PodcastJobRow;

test('Start now needs the engine launch minimum even when the row says one', async () => {
  writeEngineConfig(2);
  const db = buildDb(1, 1);
  try {
    const view = await buildRoundtableView(db, JOB);
    assert.equal(view.minGuests, 2, 'the engine floor wins over a row min_guests of 1');
    assert.equal(view.readyCount, 1);
    assert.equal(view.canStartNow, false, 'one ready guest can never start the roundtable');
    const check = checkRoundtableAction(db, 'pj_rt', 'group_start');
    assert.equal(check.ok, false);
    assert.match(check.error ?? '', /at least 2 ready guests/);
  } finally {
    db.close();
  }
});

test('Start now opens once the engine minimum is met', () => {
  writeEngineConfig(2);
  const db = buildDb(1, 2);
  try {
    const check = checkRoundtableAction(db, 'pj_rt', 'group_start');
    assert.equal(check.ok, true);
  } finally {
    db.close();
  }
});

test('the engine config value is the minimum, above the row value and below a higher row value', async () => {
  writeEngineConfig(3);
  const db = buildDb(2, 2);
  try {
    const view = await buildRoundtableView(db, JOB);
    assert.equal(view.minGuests, 3);
    const check = checkRoundtableAction(db, 'pj_rt', 'group_start');
    assert.equal(check.ok, false);
    assert.match(check.error ?? '', /at least 3 ready guests/);
  } finally {
    db.close();
  }
  writeEngineConfig(2);
  const higherRow = buildDb(4, 3);
  try {
    const check = checkRoundtableAction(higherRow, 'pj_rt', 'group_start');
    assert.equal(check.ok, false);
    assert.match(check.error ?? '', /at least 4 ready guests/);
  } finally {
    higherRow.close();
  }
});

test.after(() => {
  if (OLD_HOME === undefined) delete process.env.HOME;
  else process.env.HOME = OLD_HOME;
  if (OLD_USERPROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = OLD_USERPROFILE;
  if (OLD_PLATFORM === undefined) delete process.env.OPENCLAW_PLATFORM;
  else process.env.OPENCLAW_PLATFORM = OLD_PLATFORM;
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
});
