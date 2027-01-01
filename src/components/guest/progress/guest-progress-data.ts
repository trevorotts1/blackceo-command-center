/**
 * F35 guest receipt and progress: server-side reads for one invited guest.
 *
 * READ-ONLY against the podcast engine database (podcast_state.py is the only
 * writer). Every query is parameterized by the invitation's own job and
 * contact ids. A missing database file or a pre-wave-4 database never throws
 * to the guest: each lookup returns null and the page shows a plain state.
 *
 * SERVER ONLY. Client components import shapes from ./types only.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import type Database from 'better-sqlite3';
import { getPodcastReadDb, resolvePodcastDbPath } from '@/lib/podcast/db';
import { parseEngineTime } from '@/lib/podcast/format';
import { buildGuestSteps } from './steps';
import type { GuestDeletion, GuestHelp, GuestProgress, GuestShareFields } from './types';

/** The invitation fields this feature needs, resolved from the private token. */
export interface GuestInvitationRef {
  invitationId: string;
  jobId: string;
  contactId: string;
  showName: string | null;
}

interface GuestJobRow {
  job_id: string;
  status: string | null;
  resume_stage: string | null;
  show_name: string | null;
  host_name: string | null;
  podbean_permalink: string | null;
  location_id: string | null;
}

interface GuestSpeakerRow {
  speaker_id: string;
  sample_id: string | null;
  answers_state: string | null;
  sample_state: string | null;
}

interface GuestSampleRow {
  sample_id: string;
  state: string | null;
  expires_at: string | null;
  delete_due_at: string | null;
  deleted_at: string | null;
}

const EMPTY_SHARE: GuestShareFields = {
  listenUrl: null,
  caption: null,
  squareUrl: null,
  storyUrl: null,
};

const EMPTY_DELETION: GuestDeletion = { status: 'none', dueAt: null, deletedAt: null };

function getDbOrNull(): Database.Database | null {
  try {
    return getPodcastReadDb();
  } catch {
    return null;
  }
}

function queryRow<T>(db: Database.Database | null, sql: string, params: string[]): T | null {
  if (!db) return null;
  try {
    const row = db.prepare(sql).get(...params) as T | undefined;
    return row ?? null;
  } catch {
    // Missing wave-4 tables on an older database read as "no row yet".
    return null;
  }
}

function readJob(db: Database.Database | null, jobId: string): GuestJobRow | null {
  return queryRow<GuestJobRow>(
    db,
    'SELECT job_id, status, resume_stage, show_name, host_name, podbean_permalink, location_id ' +
      'FROM podcast_jobs WHERE job_id = ?',
    [jobId]
  );
}

function readGuestSpeaker(db: Database.Database | null, jobId: string, contactId: string): GuestSpeakerRow | null {
  return queryRow<GuestSpeakerRow>(
    db,
    'SELECT speaker_id, sample_id, answers_state, sample_state FROM podcast_speakers ' +
      "WHERE job_id = ? AND contact_id = ? AND role = 'guest' ORDER BY speaker_index ASC LIMIT 1",
    [jobId, contactId]
  );
}

function readGuestSample(
  db: Database.Database | null,
  contactId: string,
  speakerSampleId: string | null
): GuestSampleRow | null {
  if (speakerSampleId) {
    const byId = queryRow<GuestSampleRow>(
      db,
      'SELECT sample_id, state, expires_at, delete_due_at, deleted_at FROM podcast_voice_samples WHERE sample_id = ?',
      [speakerSampleId]
    );
    if (byId) return byId;
  }
  return queryRow<GuestSampleRow>(
    db,
    'SELECT sample_id, state, expires_at, delete_due_at, deleted_at FROM podcast_voice_samples ' +
      'WHERE contact_id = ? ORDER BY uploaded_at DESC LIMIT 1',
    [contactId]
  );
}

function deletionFromSample(sample: GuestSampleRow | null): GuestDeletion {
  if (!sample) return EMPTY_DELETION;
  if (sample.state === 'deleted') {
    return { status: 'deleted', dueAt: sample.delete_due_at ?? null, deletedAt: sample.deleted_at ?? null };
  }
  if (sample.state === 'delete_requested') {
    return { status: 'requested', dueAt: sample.delete_due_at ?? null, deletedAt: null };
  }
  return EMPTY_DELETION;
}

/* ------------------------------------------------------------------ */
/* The show's help contact                                             */
/* ------------------------------------------------------------------ */

/**
 * The show's help contact. One client per Command Center box, so the
 * deployment owns the contact value (a client phone or email must never live
 * in a repository file). Read from the box environment when set; when unset
 * the page falls back to the reply-to-your-message instruction.
 */
export function resolveGuestHelp(): GuestHelp | null {
  const url = (process.env.PODCAST_GUEST_HELP_URL || '').trim();
  if (/^https?:\/\/\S+$/i.test(url)) {
    try {
      const parsed = new URL(url);
      return { href: parsed.toString(), display: parsed.hostname.replace(/^www\./i, '') };
    } catch {
      // fall through to the other contact shapes
    }
  }
  const email = (process.env.PODCAST_GUEST_HELP_EMAIL || '').trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return { href: 'mailto:' + email, display: email };
  }
  const phone = (process.env.PODCAST_GUEST_HELP_PHONE || '').trim();
  const dial = phone.replace(/[^\d+]/g, '');
  if (dial.replace(/\D/g, '').length >= 7) {
    return { href: 'tel:' + dial, display: phone };
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Removal window (SPEC section 3 timing rules)                        */
/* ------------------------------------------------------------------ */

// SPEC section 3 timing table: a removal request is deleted within 24 hours,
// or by the existing deadline if that is sooner. Used only when the box does
// not carry the engine's single-source voice-rules.json.
const REMOVAL_WINDOW_FALLBACK_HOURS = 24;

const REMOVAL_HINT = /(remov|delet|withdraw|request)/i;
const HOURS_HINT = /(hour|hrs?|window|(^|[._])h([._]|$))/i;

function voiceRulesCandidates(): string[] {
  const out: string[] = [];
  const explicit = (process.env.PODCAST_VOICE_RULES_PATH || '').trim();
  if (explicit) out.push(explicit);
  out.push(
    path.join(os.homedir(), '.openclaw', 'skills', '58-podcast-production-engine', 'config', 'voice-rules.json')
  );
  out.push(path.join(path.dirname(resolvePodcastDbPath()), 'voice-rules.json'));
  return out;
}

function findRemovalHours(value: unknown, hint: string): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return REMOVAL_HINT.test(hint) && HOURS_HINT.test(hint) ? value : null;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findRemovalHours(item, hint);
      if (found !== null) return found;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const found = findRemovalHours(child, hint ? hint + '.' + key : key);
      if (found !== null) return found;
    }
  }
  return null;
}

function removalWindowHours(): number {
  for (const file of voiceRulesCandidates()) {
    try {
      if (!fs.existsSync(file)) continue;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
      const hours = findRemovalHours(parsed, '');
      if (hours !== null) return hours;
    } catch {
      // Unreadable config: try the next candidate.
    }
  }
  return REMOVAL_WINDOW_FALLBACK_HOURS;
}

function computeDueAt(requestedAtMs: number, existingDeadline: string | null, windowHours: number): string {
  let due = requestedAtMs + Math.max(1, windowHours) * 3600_000;
  const deadlineMs = parseEngineTime(existingDeadline)?.getTime() ?? null;
  if (deadlineMs !== null && deadlineMs < due) due = deadlineMs;
  return new Date(due).toISOString();
}

/* ------------------------------------------------------------------ */
/* Share area (public links only)                                      */
/* ------------------------------------------------------------------ */

const GHL_API = 'https://services.leadconnectorhq.com';
const GHL_VERSION = '2021-07-28';
const SHARE_FIELD_KEYS = {
  square: 'podcast_share_square',
  story: 'podcast_share_story',
  caption: 'podcast_share_caption',
} as const;
type ShareKey = keyof typeof SHARE_FIELD_KEYS;

const FIELD_TTL_MS = 5 * 60 * 1000;
const SHARE_TTL_MS = 60 * 1000;
const fieldIdCache = new Map<string, { at: number; ids: Partial<Record<ShareKey, string>> }>();
const shareCache = new Map<string, { at: number; values: Partial<Record<ShareKey, string>> }>();

function normalizeFieldName(name: string): string {
  return name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

/** Public http(s) URL only. A private guest link can never pass through here. */
export function publicShareUrl(value: string | null | undefined, rawToken: string): string | null {
  if (!value) return null;
  const text = value.trim();
  if (!text) return null;
  if (rawToken && text.includes(rawToken)) return null;
  if (/\/guest(\/|\?|#|$)/i.test(text)) return null;
  try {
    const url = new URL(text);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    if (url.searchParams.has('token')) return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** Plain caption text only. A private guest link can never pass through here. */
export function publicCaption(value: string | null | undefined, rawToken: string): string | null {
  if (!value) return null;
  const text = value.trim();
  if (!text || text.length > 4000) return null;
  if (rawToken && text.includes(rawToken)) return null;
  if (/\/guest(\/|\?|#|$)/i.test(text)) return null;
  return text;
}

async function ghlGet(token: string, apiPath: string): Promise<Record<string, unknown> | null> {
  try {
    const res = await fetch(GHL_API + apiPath, {
      headers: {
        Authorization: 'Bearer ' + token,
        Version: GHL_VERSION,
        Accept: 'application/json',
      },
      cache: 'no-store',
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as unknown;
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

async function shareFieldIds(token: string, locationId: string): Promise<Partial<Record<ShareKey, string>>> {
  const cached = fieldIdCache.get(locationId);
  if (cached && Date.now() - cached.at < FIELD_TTL_MS) return cached.ids;
  const data = await ghlGet(token, '/locations/' + encodeURIComponent(locationId) + '/customFields');
  const list = Array.isArray(data?.customFields) ? (data.customFields as Array<Record<string, unknown>>) : [];
  const ids: Partial<Record<ShareKey, string>> = {};
  for (const field of list) {
    const names = [field.fieldKey, field.name]
      .filter((v): v is string => typeof v === 'string')
      .map(normalizeFieldName);
    for (const shareKey of Object.keys(SHARE_FIELD_KEYS) as ShareKey[]) {
      if (ids[shareKey]) continue;
      if (names.includes(SHARE_FIELD_KEYS[shareKey]) && field.id) ids[shareKey] = String(field.id);
    }
  }
  fieldIdCache.set(locationId, { at: Date.now(), ids });
  return ids;
}

async function contactShareValues(
  token: string,
  locationId: string,
  contactId: string
): Promise<Partial<Record<ShareKey, string>>> {
  const cacheKey = locationId + ':' + contactId;
  const cached = shareCache.get(cacheKey);
  if (cached && Date.now() - cached.at < SHARE_TTL_MS) return cached.values;
  const ids = await shareFieldIds(token, locationId);
  const wanted = (Object.keys(SHARE_FIELD_KEYS) as ShareKey[]).filter((k) => Boolean(ids[k]));
  const values: Partial<Record<ShareKey, string>> = {};
  if (wanted.length > 0) {
    const body = await ghlGet(token, '/contacts/' + encodeURIComponent(contactId));
    const contact = (
      body?.contact && typeof body.contact === 'object' ? body.contact : body
    ) as Record<string, unknown> | null;
    const fields = Array.isArray(contact?.customFields)
      ? (contact.customFields as Array<Record<string, unknown>>)
      : [];
    for (const shareKey of wanted) {
      const hit = fields.find((f) => String(f.id ?? '') === ids[shareKey]);
      if (!hit) continue;
      const raw = typeof hit.value === 'string' ? hit.value : hit.fieldValue;
      if (typeof raw === 'string' && raw.trim()) values[shareKey] = raw;
    }
  }
  shareCache.set(cacheKey, { at: Date.now(), values });
  return values;
}

async function readShareKit(
  locationId: string | null,
  contactId: string,
  rawToken: string
): Promise<{ caption: string | null; squareUrl: string | null; storyUrl: string | null }> {
  const empty = { caption: null, squareUrl: null, storyUrl: null };
  const token = (process.env.GOHIGHLEVEL_API_KEY || '').trim();
  if (!token || !locationId || !contactId) return empty;
  const values = await contactShareValues(token, locationId, contactId);
  return {
    caption: publicCaption(values.caption, rawToken),
    squareUrl: publicShareUrl(values.square, rawToken),
    storyUrl: publicShareUrl(values.story, rawToken),
  };
}

/* ------------------------------------------------------------------ */
/* Public reads                                                        */
/* ------------------------------------------------------------------ */

/** Full receipt and progress view for a link that is still valid. */
export async function loadGuestProgress(inv: GuestInvitationRef, rawToken: string): Promise<GuestProgress> {
  const db = getDbOrNull();
  const job = readJob(db, inv.jobId);
  const speaker = readGuestSpeaker(db, inv.jobId, inv.contactId);
  const sample = readGuestSample(db, inv.contactId, speaker?.sample_id ?? null);
  const status = job?.status ?? null;
  const live = status === 'complete';
  // "Your part is finished." once the answers and a usable recording are saved.
  // Answers count from the first saved answer through interview_finished; the
  // recording counts only when sample_state is ready, which the engine sets
  // after the sound check and the stored upload read-back. An uploaded clip
  // that fails the sound check keeps the guest's part open so they can record
  // again.
  const answersSaved = speaker?.answers_state === 'saved' || speaker?.answers_state === 'finished';
  const recordingSaved = speaker?.sample_state === 'ready';
  const finished = Boolean(answersSaved && recordingSaved);

  let share: GuestShareFields = EMPTY_SHARE;
  if (live) {
    const kit = await readShareKit(job?.location_id ?? null, inv.contactId, rawToken);
    share = { listenUrl: publicShareUrl(job?.podbean_permalink ?? null, rawToken), ...kit };
  }

  return {
    showName: job?.show_name ?? inv.showName ?? null,
    hostName: job?.host_name ?? null,
    finished,
    steps: buildGuestSteps(status, job?.resume_stage ?? null),
    live,
    share,
    deletion: deletionFromSample(sample),
    help: resolveGuestHelp(),
  };
}

/** The small view an expired or replaced link still receives: no interview data. */
export interface GuestLinkOutcome {
  showName: string | null;
  deletion: GuestDeletion;
  help: GuestHelp | null;
}

export function readGuestLinkOutcome(inv: GuestInvitationRef | null): GuestLinkOutcome {
  if (!inv) return { showName: null, deletion: EMPTY_DELETION, help: resolveGuestHelp() };
  const db = getDbOrNull();
  const job = readJob(db, inv.jobId);
  const speaker = readGuestSpeaker(db, inv.jobId, inv.contactId);
  const sample = readGuestSample(db, inv.contactId, speaker?.sample_id ?? null);
  return {
    showName: job?.show_name ?? inv.showName ?? null,
    deletion: deletionFromSample(sample),
    help: resolveGuestHelp(),
  };
}

/** What a removal request needs right now, read without changing anything. */
export interface VoiceDeleteContext {
  requestedAt: string;
  dueAt: string;
  alreadyRequested: boolean;
  alreadyDeleted: boolean;
  deletedAt: string | null;
  sampleId: string | null;
}

export function readVoiceDeleteContext(inv: GuestInvitationRef): VoiceDeleteContext {
  const db = getDbOrNull();
  const speaker = readGuestSpeaker(db, inv.jobId, inv.contactId);
  const sample = readGuestSample(db, inv.contactId, speaker?.sample_id ?? null);
  const now = Date.now();
  const requestedAt = new Date(now).toISOString();
  const sampleId = sample?.sample_id ?? null;
  if (sample?.state === 'deleted') {
    return {
      requestedAt,
      dueAt: sample.delete_due_at ?? requestedAt,
      alreadyRequested: true,
      alreadyDeleted: true,
      deletedAt: sample.deleted_at ?? null,
      sampleId,
    };
  }
  if (sample?.state === 'delete_requested') {
    return {
      requestedAt,
      dueAt: sample.delete_due_at ?? computeDueAt(now, sample.expires_at ?? null, removalWindowHours()),
      alreadyRequested: true,
      alreadyDeleted: false,
      deletedAt: null,
      sampleId,
    };
  }
  return {
    requestedAt,
    dueAt: computeDueAt(now, sample?.expires_at ?? null, removalWindowHours()),
    alreadyRequested: false,
    alreadyDeleted: false,
    deletedAt: null,
    sampleId,
  };
}
