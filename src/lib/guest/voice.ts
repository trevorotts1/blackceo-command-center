/**
 * Podcast guest mini app (F24): the voice sample rules shown on the voice page
 * and enforced by POST /api/guest/voice.
 *
 * Every timing and size number is read from the engine's voice-rules.json
 * (podcast_engine.voice_rules) through the one lookup below; the SPEC section
 * 3 numbers stay as the fallback when a box carries no rules file:
 *   - voice sample: goal 20 to 30 seconds, at least 10 seconds of usable
 *     speech, 8 MB at most;
 *   - local temp space for uploads: 200 MB at most;
 *   - the card's own limit: 5 uploads per invitation per hour;
 *   - guest session: 2 hours (in session.ts).
 * The recording is used, kept and deleted in these words from section 3.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { getPodcastReadDb, resolvePodcastDbPath } from '@/lib/podcast/db';

/* ------------------------------------------------------------------ */
/* Numbers from the engine's voice-rules.json (SPEC section 3)         */
/* ------------------------------------------------------------------ */

/**
 * Where the box keeps the engine's single-source voice-rules.json:
 * PODCAST_VOICE_RULES_PATH when set, the installed Skill 58 config folder,
 * then a copy beside the job database. The receipt page uses this same lookup.
 */
export function voiceRulesCandidates(): string[] {
  const out: string[] = [];
  const explicit = (process.env.PODCAST_VOICE_RULES_PATH || '').trim();
  if (explicit) out.push(explicit);
  out.push(
    path.join(os.homedir(), '.openclaw', 'skills', '58-podcast-production-engine', 'config', 'voice-rules.json')
  );
  out.push(path.join(path.dirname(resolvePodcastDbPath()), 'voice-rules.json'));
  return out;
}

/** The engine's podcast_engine.voice_rules object, or null when no rules file is readable. */
export function readEngineVoiceRules(): Record<string, unknown> | null {
  for (const file of voiceRulesCandidates()) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        podcast_engine?: { voice_rules?: unknown };
      };
      const rules = parsed?.podcast_engine?.voice_rules;
      if (rules && typeof rules === 'object' && !Array.isArray(rules)) {
        return rules as Record<string, unknown>;
      }
    } catch {
      // Unreadable config: try the next candidate.
    }
  }
  return null;
}

/**
 * One positive number from the engine's voice-rules.json. A dotted key walks
 * into a nested rule (voice_sample_goal_seconds.min); the SPEC section 3 value
 * is the fallback when the file or the key is absent.
 */
export function voiceRuleNumber(keyPath: string, fallback: number): number {
  let value: unknown = readEngineVoiceRules();
  for (const part of keyPath.split('.')) {
    if (!value || typeof value !== 'object') return fallback;
    value = (value as Record<string, unknown>)[part];
  }
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : fallback;
}

export const GUEST_VOICE_GOAL_MIN_SECONDS = voiceRuleNumber('voice_sample_goal_seconds.min', 20);
export const GUEST_VOICE_GOAL_MAX_SECONDS = voiceRuleNumber('voice_sample_goal_seconds.max', 30);
export const GUEST_VOICE_MIN_USABLE_SECONDS = voiceRuleNumber('voice_sample_min_usable_seconds', 10);
export const GUEST_VOICE_MAX_BYTES = voiceRuleNumber('voice_sample_max_bytes', 8 * 1024 * 1024);
export const GUEST_VOICE_TMP_MAX_BYTES = voiceRuleNumber('local_upload_temp_max_bytes', 200 * 1024 * 1024);
export const GUEST_VOICE_UPLOADS_PER_HOUR = 5;
/** Stop the recorder well before the 8 MB cap (RecordAnswerButton stops at 3 min). */
export const GUEST_VOICE_MAX_RECORD_SECONDS = voiceRuleNumber('spoken_answer_max_seconds', 120);

/** Names the voice permission wording rendered on the voice page (meta.json wording_version). */
export const GUEST_VOICE_WORDING_VERSION = 'v1';

export const GUEST_VOICE_CONSENT_LABEL = 'I am 18 or older and I say yes';
export const GUEST_VOICE_QUIET_MESSAGE = 'Move your phone closer and try again.';

/** How the recording is used (section 3 voice rules). */
export const GUEST_VOICE_USE_TEXT =
  'Your recording and its exact words are used to make an AI voice that reads your own answers for this show. The voice only says what you told us. The show notes say the voices were made with AI and with permission.';

/** Where the recording is kept. */
export const GUEST_VOICE_KEEP_TEXT =
  "Your recording is kept in the show's own private cloud folder. It never goes into the survey account's media library or any automation log.";

/** When the recording is deleted (section 3 timing table). */
export const GUEST_VOICE_DELETE_TEXT =
  'It is deleted 14 days after the first episode that uses it is published, and that date is never moved later. If you ask for it to be removed, it is deleted within 24 hours, or by that deadline if that is sooner. If no episode uses it, it is deleted 14 days after you record it.';

export const GUEST_VOICE_SCOPE_TEXT =
  'One permission covers up to 7 different episodes of this show. No guest voice is ever saved as a voice model.';

/** The statement the guest reads, with the guest's first name and the show name filled in. */
export function voicePermissionStatement(firstName: string | null, showName: string): string {
  const name = (firstName ?? '').trim() || 'your guest';
  return `I'm ${name}. I'm 18 or older. I give ${showName} permission to use my recording to generate my voice for up to seven episodes of this show.`;
}

export const GUEST_VOICE_EXTRA_SENTENCE_PROMPT =
  'Then say one more sentence in your normal voice, in the same take.';

/* ------------------------------------------------------------------ */
/* Temp upload folder beside the job database                          */
/* ------------------------------------------------------------------ */

/** Invitation ids are engine ids; refuse anything that could leave the folder tree. */
export function isSafeInvitationId(invitationId: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(invitationId);
}

/** Root of the private temp upload tree: guest-voice-tmp/ beside the job database. */
export function guestVoiceTmpRoot(): string {
  return path.join(path.dirname(resolvePodcastDbPath()), 'guest-voice-tmp');
}

/** One invitation's private temp folder: guest-voice-tmp/<invitation_id>/. */
export function guestVoiceTmpDir(invitationId: string): string {
  return path.join(guestVoiceTmpRoot(), invitationId);
}

/** Total bytes of the temp upload tree. Symlinks are not followed. */
export function directorySizeBytes(root: string): number {
  let total = 0;
  const stack: string[] = [root];
  while (stack.length > 0) {
    const dir = stack.pop() as string;
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry);
      let stat: ReturnType<typeof fs.lstatSync>;
      try {
        stat = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) stack.push(full);
      else if (stat.isFile()) total += stat.size;
    }
  }
  return total;
}

/* ------------------------------------------------------------------ */
/* 5 uploads per invitation per hour                                   */
/* ------------------------------------------------------------------ */

interface UploadBucket {
  windowStart: number;
  count: number;
}
const uploadBuckets = new Map<string, UploadBucket>();

/**
 * Sliding one-hour window per invitation; returns true when the upload is allowed.
 * shortcut: in-process window (the social-theme exchange limiter pattern);
 * move to a shared store when more than one CC worker serves guest uploads.
 */
export function allowGuestVoiceUpload(invitationId: string, nowMs: number = Date.now()): boolean {
  const bucket = uploadBuckets.get(invitationId);
  if (!bucket || nowMs - bucket.windowStart >= 60 * 60 * 1000) {
    uploadBuckets.set(invitationId, { windowStart: nowMs, count: 1 });
    return true;
  }
  bucket.count += 1;
  return bucket.count <= GUEST_VOICE_UPLOADS_PER_HOUR;
}

/* ------------------------------------------------------------------ */
/* What the engine last reported for this guest's sample               */
/* ------------------------------------------------------------------ */

export type GuestSampleState = 'none' | 'uploaded' | 'ready' | 'failed' | 'expired' | 'deleted';

/** Read the guest speaker's sample_state for this job. Read only. */
export function readGuestSampleState(jobId: string | null, contactId: string | null): GuestSampleState {
  if (!jobId || !contactId) return 'none';
  const db = getPodcastReadDb();
  if (!db) return 'none';
  try {
    const row = db
      .prepare(
        "SELECT sample_state FROM podcast_speakers WHERE job_id = ? AND contact_id = ? AND role = 'guest' " +
          'ORDER BY speaker_index ASC LIMIT 1',
      )
      .get(jobId, contactId) as { sample_state: string | null } | undefined;
    const state = row?.sample_state;
    if (
      state === 'none' ||
      state === 'uploaded' ||
      state === 'ready' ||
      state === 'failed' ||
      state === 'expired' ||
      state === 'deleted'
    ) {
      return state;
    }
    return 'none';
  } catch {
    // Engine schema not there yet: nothing stored.
    return 'none';
  }
}
