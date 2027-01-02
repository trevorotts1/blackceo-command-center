/**
 * Podcast host question library (F56). Server only.
 *
 * The host records a question clip once and reuses it for every episode. The
 * library holds the Duo question sets, one per story style, plus the fixed
 * Roundtable set (card F34's three question ids and texts), with the host's
 * clip and captions attached to each question.
 *
 * Versioning. Every save writes a new, numbered, immutable snapshot of the
 * whole library in question-library/versions/v<N>.json. Nothing ever rewrites
 * an older snapshot. The engine's invitation create command saves the version
 * current at that moment in podcast_invitations.question_set_version; guest
 * screens read that saved version through getQuestionSetForInvitation(), so a
 * host change later never changes an invitation that is already out.
 *
 * Captions. A clip carries captions before it can be used: a clip without
 * captions has usable false, no clip URL and is refused by the clip route.
 * Clips are 50 MB at most.
 *
 * Storage. Everything lives beside the job database, with the show's own
 * files: question-library/versions/ and question-library/clips/. The guest
 * sample folder is guest-voice-tmp/ (F24); nothing here is ever written
 * there, so host question clips and guest recordings never share a folder.
 */

import fs from 'fs';
import path from 'path';
import { createHash, randomBytes } from 'crypto';
import { getPodcastReadDb, resolvePodcastDbPath } from './db';

/** Card F56 step 3: clips are 50 MB at most. */
export const QUESTION_CLIP_MAX_BYTES = 50 * 1024 * 1024;
/** Guard for one question's captions text (the host's own words for the clip). */
export const QUESTION_CAPTION_MAX_CHARS = 2000;

export const DUO_SET_KEYS = ['counter_intuitive', 'vulnerable', 'provocative', 'passionate'] as const;
export type DuoSetKey = (typeof DUO_SET_KEYS)[number];

/** Card F34: the fixed Roundtable set has its own key and is never a Duo choice. */
export const ROUNDTABLE_SET_KEY = 'roundtable' as const;
export const QUESTION_SET_KEYS = [...DUO_SET_KEYS, ROUNDTABLE_SET_KEY] as const;
export type QuestionSetKey = (typeof QUESTION_SET_KEYS)[number];

export const DUO_SET_LABELS: Record<DuoSetKey, string> = {
  counter_intuitive: 'Counter-intuitive',
  vulnerable: 'Vulnerable',
  provocative: 'Provocative',
  passionate: 'Passionate',
};

const SET_LABELS: Record<QuestionSetKey, string> = {
  ...DUO_SET_LABELS,
  [ROUNDTABLE_SET_KEY]: 'Roundtable',
};

interface QuestionSeed {
  id: string;
  text: string;
}

/**
 * The Duo question bank, one set per survey story style, matching the F52
 * guest question screens: the survey-backed question the guest already saw
 * plus the questions the survey never asked, always ending with the follow-up.
 */
const DUO_FOLLOW_UP: QuestionSeed = {
  id: 'turning_point',
  text: 'Can you take me back to the moment that changed things?',
};

const DUO_QUESTION_SEEDS: Record<DuoSetKey, QuestionSeed[]> = {
  counter_intuitive: [
    {
      id: 'what_is_true',
      text: 'What do most people get wrong about your topic? Tell us what is true.',
    },
    { id: 'first_saw_it', text: 'When did you first see that for yourself?' },
    { id: 'do_differently', text: 'What do you want people to do differently after they hear you?' },
    DUO_FOLLOW_UP,
  ],
  vulnerable: [
    { id: 'one_thing', text: 'What is the one thing you want people to know when your show ends?' },
    { id: 'what_happened', text: 'What happened in your life that made you believe that?' },
    { id: 'same_thing', text: 'What do you want to say to someone going through the same thing?' },
    DUO_FOLLOW_UP,
  ],
  provocative: [
    { id: 'not_true', text: 'What do people in your line of work believe that is just not true?' },
    { id: 'how_you_know', text: 'How do you know it is not true? Tell us what you saw.' },
    { id: 'do_instead', text: 'What should people do instead?' },
    { id: 'pushback', text: 'Who pushes back the hardest on this, and what do you tell them?' },
    DUO_FOLLOW_UP,
  ],
  passionate: [
    { id: 'keep_one_thing', text: 'If people forget the rest, what one thing should they keep?' },
    { id: 'how_they_feel', text: 'How do you want people to feel when they hear you?' },
    { id: 'why_it_matters', text: 'What story shows why this matters to you?' },
    { id: 'first_step', text: 'What should someone do first if they want this too?' },
    DUO_FOLLOW_UP,
  ],
};

/**
 * Card F34 step 3: the three fixed Roundtable questions, verbatim the ids and
 * texts the guest screens use (src/components/guest/questions/roundtable-questions.ts).
 */
const ROUNDTABLE_QUESTION_SEEDS: QuestionSeed[] = [
  { id: 'what_you_believe', text: 'What do you believe about this?' },
  { id: 'what_made_you_believe_it', text: 'What happened in your life that made you believe it?' },
  { id: 'what_people_do_next', text: 'What do you want people to do next?' },
];

const QUESTION_SEEDS: Record<QuestionSetKey, QuestionSeed[]> = {
  ...DUO_QUESTION_SEEDS,
  [ROUNDTABLE_SET_KEY]: ROUNDTABLE_QUESTION_SEEDS,
};

/* ------------------------------------------------------------------ */
/* Stored snapshot shapes (never sent raw to the browser)              */
/* ------------------------------------------------------------------ */

export interface QuestionClipSnapshot {
  clip_id: string;
  /** Stored file name under question-library/clips/ (never a client path). */
  file: string;
  mime: string;
  bytes: number;
  sha256: string;
  recorded_at: string;
  /** Null until the host adds captions; a clip without captions is unusable. */
  captions: string | null;
  usable: boolean;
}

export interface QuestionSnapshot {
  id: string;
  text: string;
  clip: QuestionClipSnapshot | null;
}

export interface QuestionSetSnapshot {
  key: QuestionSetKey;
  label: string;
  questions: QuestionSnapshot[];
}

export interface QuestionLibrarySnapshot {
  version: number;
  created_at: string;
  selected_set: DuoSetKey;
  sets: Record<QuestionSetKey, QuestionSetSnapshot>;
}

/* ------------------------------------------------------------------ */
/* Host-facing views (safe for the browser)                            */
/* ------------------------------------------------------------------ */

export interface LibraryClipView {
  clipId: string;
  mime: string;
  bytes: number;
  recordedAt: string;
  captions: string | null;
  usable: boolean;
  /** Audio URL only while the clip is usable; null until it has captions. */
  url: string | null;
}

export interface LibraryQuestionView {
  id: string;
  text: string;
  clip: LibraryClipView | null;
}

export interface LibrarySetView {
  key: QuestionSetKey;
  label: string;
  questions: LibraryQuestionView[];
}

export interface QuestionLibraryState {
  currentVersion: number | null;
  versions: number[];
  selectedSet: DuoSetKey;
  sets: LibrarySetView[];
}

/* ------------------------------------------------------------------ */
/* Guest-facing question set (read by invitation version)              */
/* ------------------------------------------------------------------ */

export interface QuestionSetQuestion {
  id: string;
  text: string;
  /** Captions for the host clip; null when the question has no usable clip. */
  captions: string | null;
  /** The usable clip's id; null when the question has no captioned clip. */
  clipId: string | null;
  /**
   * Host-side audio URL of the usable clip, null when there is no captioned
   * clip. The guest screens (F34) serve the same clip through their own guest
   * route, reading the bytes with readQuestionClipBytes(clipId).
   */
  clipUrl: string | null;
}

export interface QuestionSet {
  version: number;
  createdAt: string;
  set: QuestionSetKey;
  label: string;
  questions: QuestionSetQuestion[];
}

export interface InvitationQuestionSet {
  invitationId: string;
  version: number | null;
  questionSet: QuestionSet | null;
}

export type SaveResult = { ok: true; version: number } | { ok: false; error: string };

export type SaveClipResult =
  | { ok: true; version: number; clipId: string; usable: boolean; captions: string | null }
  | { ok: false; error: string };

export type StateResult = { ok: true; state: QuestionLibraryState } | { ok: false; error: string };

export type ClipBytesResult =
  | { ok: true; bytes: Uint8Array; mime: string }
  | { ok: false; error: 'clip_not_found' | 'captions_required' };

/* ------------------------------------------------------------------ */
/* Paths                                                               */
/* ------------------------------------------------------------------ */

/** Library root beside the job database, with the show's own files. */
export function resolveQuestionLibraryRoot(): string {
  return path.join(path.dirname(resolvePodcastDbPath()), 'question-library');
}

function versionsDir(): string {
  return path.join(resolveQuestionLibraryRoot(), 'versions');
}

function clipsDir(): string {
  return path.join(resolveQuestionLibraryRoot(), 'clips');
}

function versionFile(n: number): string {
  return path.join(versionsDir(), `v${n}.json`);
}

export function questionClipUrl(clipId: string): string {
  return `/api/podcast/questions/clips/${clipId}`;
}

/* ------------------------------------------------------------------ */
/* Guards and defaults                                                 */
/* ------------------------------------------------------------------ */

export function isDuoSetKey(value: unknown): value is DuoSetKey {
  return typeof value === 'string' && (DUO_SET_KEYS as readonly string[]).includes(value);
}

export function isQuestionSetKey(value: unknown): value is QuestionSetKey {
  return typeof value === 'string' && (QUESTION_SET_KEYS as readonly string[]).includes(value);
}

const CLIP_ID_PATTERN = /^c_[a-z0-9]{6,64}$/;
const CLIP_FILE_PATTERN = /^c_[a-z0-9]{6,64}\.[a-z0-9]{2,5}$/;
const INVITATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/** Accept a version number or its text form (for example "3" or "v3"). */
export function parseQuestionSetVersion(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isInteger(value) && value >= 1 ? value : null;
  }
  if (typeof value === 'string') {
    const match = /^v?(\d+)$/i.exec(value.trim());
    if (!match) return null;
    const n = Number(match[1]);
    return Number.isInteger(n) && n >= 1 ? n : null;
  }
  return null;
}

function defaultSets(): Record<QuestionSetKey, QuestionSetSnapshot> {
  const sets = {} as Record<QuestionSetKey, QuestionSetSnapshot>;
  for (const key of QUESTION_SET_KEYS) {
    sets[key] = {
      key,
      label: SET_LABELS[key],
      questions: QUESTION_SEEDS[key].map((q) => ({ id: q.id, text: q.text, clip: null })),
    };
  }
  return sets;
}

function defaultSnapshot(): QuestionLibrarySnapshot {
  return {
    version: 0,
    created_at: '',
    selected_set: 'counter_intuitive',
    sets: defaultSets(),
  };
}

function normalizeSnapshot(parsed: QuestionLibrarySnapshot): QuestionLibrarySnapshot {
  const defaults = defaultSets();
  const sets = {} as Record<QuestionSetKey, QuestionSetSnapshot>;
  for (const key of QUESTION_SET_KEYS) {
    const found = parsed.sets ? parsed.sets[key] : undefined;
    sets[key] =
      found && Array.isArray(found.questions)
        ? { key, label: found.label || SET_LABELS[key], questions: found.questions }
        : defaults[key];
  }
  return {
    version: parsed.version,
    created_at: typeof parsed.created_at === 'string' ? parsed.created_at : '',
    selected_set: isDuoSetKey(parsed.selected_set) ? parsed.selected_set : 'counter_intuitive',
    sets,
  };
}

function cloneSnapshot(snapshot: QuestionLibrarySnapshot): QuestionLibrarySnapshot {
  return JSON.parse(JSON.stringify(snapshot)) as QuestionLibrarySnapshot;
}

/* ------------------------------------------------------------------ */
/* Reading the version files                                           */
/* ------------------------------------------------------------------ */

function listVersionNumbers(): number[] {
  let names: string[];
  try {
    names = fs.readdirSync(versionsDir());
  } catch {
    return [];
  }
  const nums: number[] = [];
  for (const name of names) {
    const match = /^v(\d+)\.json$/.exec(name);
    if (!match) continue;
    const n = Number(match[1]);
    if (Number.isInteger(n) && n >= 1) nums.push(n);
  }
  nums.sort((a, b) => a - b);
  return nums;
}

/** Null when that version does not exist. Throws when the file exists but is unreadable. */
function readVersionFile(n: number): QuestionLibrarySnapshot | null {
  let raw: string;
  try {
    raw = fs.readFileSync(versionFile(n), 'utf8');
  } catch {
    return null;
  }
  const parsed = JSON.parse(raw) as QuestionLibrarySnapshot;
  if (!parsed || typeof parsed !== 'object' || typeof parsed.version !== 'number' || parsed.version !== n) {
    throw new Error('question library version file is unreadable');
  }
  return normalizeSnapshot(parsed);
}

function loadLatestForEdit(): QuestionLibrarySnapshot {
  const versions = listVersionNumbers();
  if (versions.length === 0) return defaultSnapshot();
  const latest = readVersionFile(versions[versions.length - 1]);
  if (!latest) throw new Error('question library latest version is missing');
  return latest;
}

/**
 * Write the next numbered snapshot atomically. The whole read of the previous
 * snapshot and this write run synchronously in one turn, so two saves in one
 * worker cannot pick the same number.
 * shortcut: one Command Center worker process writes the library;
 * add a lock file if more than one worker ever serves saves.
 */
function writeNewVersion(base: QuestionLibrarySnapshot): QuestionLibrarySnapshot {
  const versions = listVersionNumbers();
  const next = (versions.length > 0 ? versions[versions.length - 1] : 0) + 1;
  const snapshot: QuestionLibrarySnapshot = {
    version: next,
    created_at: new Date().toISOString(),
    selected_set: base.selected_set,
    sets: base.sets,
  };
  const dir = versionsDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = path.join(dir, `.v${next}.json.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(snapshot, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, versionFile(next));
  return snapshot;
}

/* ------------------------------------------------------------------ */
/* View builders                                                       */
/* ------------------------------------------------------------------ */

function clipIsUsable(clip: QuestionClipSnapshot | null): clip is QuestionClipSnapshot {
  return !!clip && clip.usable === true && typeof clip.captions === 'string' && clip.captions.trim().length > 0;
}

function toClipView(clip: QuestionClipSnapshot | null): LibraryClipView | null {
  if (!clip) return null;
  const usable = clipIsUsable(clip);
  return {
    clipId: clip.clip_id,
    mime: clip.mime,
    bytes: clip.bytes,
    recordedAt: clip.recorded_at,
    captions: usable ? clip.captions : null,
    usable,
    url: usable ? questionClipUrl(clip.clip_id) : null,
  };
}

function toLibrarySetView(snapshot: QuestionLibrarySnapshot, key: QuestionSetKey): LibrarySetView {
  const set = snapshot.sets[key];
  return {
    key,
    label: set ? set.label : SET_LABELS[key],
    questions: (set ? set.questions : []).map((q) => ({
      id: q.id,
      text: q.text,
      clip: toClipView(q.clip),
    })),
  };
}

function toQuestionSet(snapshot: QuestionLibrarySnapshot, key: QuestionSetKey): QuestionSet {
  const set = snapshot.sets[key];
  return {
    version: snapshot.version,
    createdAt: snapshot.created_at,
    set: key,
    label: set ? set.label : SET_LABELS[key],
    questions: (set ? set.questions : []).map((q) => {
      const clip = q.clip;
      if (!clipIsUsable(clip)) {
        return { id: q.id, text: q.text, captions: null, clipId: null, clipUrl: null };
      }
      return {
        id: q.id,
        text: q.text,
        captions: clip.captions,
        clipId: clip.clip_id,
        clipUrl: questionClipUrl(clip.clip_id),
      };
    }),
  };
}

/* ------------------------------------------------------------------ */
/* Reads                                                               */
/* ------------------------------------------------------------------ */

/** The host screen state: latest version, version list and all sets. */
export function getQuestionLibraryState(): StateResult {
  try {
    const versions = listVersionNumbers();
    const latest = versions.length > 0 ? readVersionFile(versions[versions.length - 1]) : null;
    const snapshot = latest ?? defaultSnapshot();
    return {
      ok: true,
      state: {
        currentVersion: latest ? latest.version : null,
        versions,
        selectedSet: snapshot.selected_set,
        sets: QUESTION_SET_KEYS.map((key) => toLibrarySetView(snapshot, key)),
      },
    };
  } catch {
    return { ok: false, error: 'library_unreadable' };
  }
}

/** The current version number, or null before the first save. */
export function currentQuestionSetVersion(): number | null {
  const versions = listVersionNumbers();
  return versions.length > 0 ? versions[versions.length - 1] : null;
}

/**
 * The version an invitation made now must save in
 * podcast_invitations.question_set_version (string form for the engine's
 * invitation create command). Null before the first save, which leaves the
 * guest screens on their built-in Duo defaults.
 */
export function questionSetVersionForNewInvitation(): string | null {
  const current = currentQuestionSetVersion();
  return current === null ? null : String(current);
}

/**
 * Return the question set for one saved version. The versioned read: this
 * never falls back to the current version. When setKey is given (the guest's
 * story style) that set is returned; otherwise the host's chosen Duo set.
 */
export function getQuestionSetByVersion(version: unknown, setKey?: unknown): QuestionSet | null {
  const n = parseQuestionSetVersion(version);
  if (n === null) return null;
  let snapshot: QuestionLibrarySnapshot | null;
  try {
    snapshot = readVersionFile(n);
  } catch {
    return null;
  }
  if (!snapshot) return null;
  const key: QuestionSetKey = isQuestionSetKey(setKey) ? setKey : snapshot.selected_set;
  return toQuestionSet(snapshot, key);
}

/** Read question_set_version and product saved on one invitation row. Read only. */
function readInvitationLibraryRow(invitationId: string): { version: string | null; product: string | null } | null {
  if (!INVITATION_ID_PATTERN.test(invitationId)) return null;
  const db = getPodcastReadDb();
  if (!db) return null;
  try {
    const row = db
      .prepare('SELECT question_set_version, product FROM podcast_invitations WHERE invitation_id = ?')
      .get(invitationId) as { question_set_version: string | null; product: string | null } | undefined;
    if (!row) return null;
    const version =
      typeof row.question_set_version === 'string' && row.question_set_version.trim().length > 0
        ? row.question_set_version.trim()
        : null;
    const product =
      typeof row.product === 'string' && row.product.trim().length > 0 ? row.product.trim().toLowerCase() : null;
    return { version, product };
  } catch {
    return null;
  }
}

/** Read the question_set_version saved on one invitation row. Read only. */
export function getInvitationQuestionSetVersion(invitationId: string): string | null {
  return readInvitationLibraryRow(invitationId)?.version ?? null;
}

/**
 * The question set for a guest: the version saved on the invitation when it
 * was made, never the current version. An invitation with no saved version
 * returns a null questionSet so the guest screens keep their built-in
 * defaults. A Roundtable invitation always gets the fixed Roundtable set; a
 * Duo invitation gets its story style's set (or the host's chosen Duo set).
 */
export function getQuestionSetForInvitation(invitationId: string, setKey?: unknown): InvitationQuestionSet {
  const row = readInvitationLibraryRow(invitationId);
  const saved = row?.version ?? null;
  if (!saved) return { invitationId, version: null, questionSet: null };
  const version = parseQuestionSetVersion(saved);
  if (version === null) return { invitationId, version: null, questionSet: null };
  const key = row?.product === 'roundtable' ? ROUNDTABLE_SET_KEY : setKey;
  return { invitationId, version, questionSet: getQuestionSetByVersion(version, key) };
}

/** Find a clip by id across the sets of one snapshot. */
function findClipInSnapshot(snapshot: QuestionLibrarySnapshot, clipId: string): QuestionClipSnapshot | null {
  for (const key of QUESTION_SET_KEYS) {
    const set = snapshot.sets[key];
    if (!set) continue;
    for (const q of set.questions) {
      if (q.clip && q.clip.clip_id === clipId) return q.clip;
    }
  }
  return null;
}

/**
 * Clip bytes for the clip route. A clip without captions is refused here, so
 * it cannot be used anywhere. The newest version that mentions the clip wins:
 * captions added later turn the clip usable in a later version.
 */
export function readQuestionClipBytes(clipId: unknown): ClipBytesResult {
  if (typeof clipId !== 'string' || !CLIP_ID_PATTERN.test(clipId)) {
    return { ok: false, error: 'clip_not_found' };
  }
  let versions: number[];
  try {
    versions = listVersionNumbers();
  } catch {
    return { ok: false, error: 'clip_not_found' };
  }
  for (let i = versions.length - 1; i >= 0; i -= 1) {
    let snapshot: QuestionLibrarySnapshot | null;
    try {
      snapshot = readVersionFile(versions[i]);
    } catch {
      continue;
    }
    if (!snapshot) continue;
    const clip = findClipInSnapshot(snapshot, clipId);
    if (!clip) continue;
    if (!clipIsUsable(clip)) return { ok: false, error: 'captions_required' };
    if (!CLIP_FILE_PATTERN.test(clip.file)) return { ok: false, error: 'clip_not_found' };
    try {
      const bytes = fs.readFileSync(path.join(clipsDir(), clip.file));
      return { ok: true, bytes: new Uint8Array(bytes), mime: clip.mime };
    } catch {
      return { ok: false, error: 'clip_not_found' };
    }
  }
  return { ok: false, error: 'clip_not_found' };
}

/* ------------------------------------------------------------------ */
/* Saves (each one makes a new version number)                         */
/* ------------------------------------------------------------------ */

function cleanCaptions(value: unknown): { ok: true; captions: string | null } | { ok: false; error: string } {
  if (value === null || value === undefined) return { ok: true, captions: null };
  if (typeof value !== 'string') return { ok: true, captions: null };
  const trimmed = value.trim();
  if (trimmed.length === 0) return { ok: true, captions: null };
  if (trimmed.length > QUESTION_CAPTION_MAX_CHARS) return { ok: false, error: 'captions_too_long' };
  return { ok: true, captions: trimmed };
}

/** Choose the Duo question set the host works with. Saves a new version. */
export function saveDuoSetChoice(setKey: unknown): SaveResult {
  if (!isDuoSetKey(setKey)) return { ok: false, error: 'unknown_question_set' };
  try {
    const base = cloneSnapshot(loadLatestForEdit());
    base.selected_set = setKey;
    const saved = writeNewVersion(base);
    return { ok: true, version: saved.version };
  } catch {
    return { ok: false, error: 'save_failed' };
  }
}

function extensionForMime(mime: string): string {
  const lower = mime.toLowerCase();
  if (lower.includes('mp4') || lower.includes('m4a') || lower.includes('aac')) return 'm4a';
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('mpeg') || lower.includes('mp3')) return 'mp3';
  return 'webm';
}

export interface SaveQuestionClipInput {
  setKey: unknown;
  questionId: unknown;
  bytes: Uint8Array;
  mime?: string | null;
  captions?: unknown;
}

/**
 * Record or replace one question's clip. The clip file is written under
 * question-library/clips/ (never the guest sample folder). With captions the
 * clip is usable at once; without captions it is stored pending and cannot be
 * used until captions are added. Saves a new version either way.
 */
export function saveQuestionClip(input: SaveQuestionClipInput): SaveClipResult {
  const setKey = input.setKey;
  if (!isQuestionSetKey(setKey)) return { ok: false, error: 'unknown_question_set' };
  const questionId = typeof input.questionId === 'string' ? input.questionId.trim() : '';
  if (!questionId) return { ok: false, error: 'unknown_question' };

  const bytes = input.bytes;
  if (!bytes || bytes.length === 0) return { ok: false, error: 'clip_empty' };
  if (bytes.length > QUESTION_CLIP_MAX_BYTES) return { ok: false, error: 'clip_too_large' };

  const mimeRaw = typeof input.mime === 'string' ? input.mime.trim().toLowerCase() : '';
  if (mimeRaw && !mimeRaw.startsWith('audio/')) return { ok: false, error: 'audio_required' };
  const mime = mimeRaw || 'audio/webm';

  const cleaned = cleanCaptions(input.captions);
  if (!cleaned.ok) return { ok: false, error: cleaned.error };

  try {
    const base = cloneSnapshot(loadLatestForEdit());
    const set = base.sets[setKey];
    const question = set ? set.questions.find((q) => q.id === questionId) : undefined;
    if (!question) return { ok: false, error: 'unknown_question' };

    const clipId = `c_${Date.now().toString(36)}${randomBytes(6).toString('hex')}`;
    const ext = extensionForMime(mime);
    const fileName = `${clipId}.${ext}`;
    const sha256 = createHash('sha256').update(bytes).digest('hex');

    const dir = clipsDir();
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const clipPath = path.join(dir, fileName);
    fs.writeFileSync(clipPath, bytes, { mode: 0o600 });

    const captions = cleaned.captions;
    question.clip = {
      clip_id: clipId,
      file: fileName,
      mime,
      bytes: bytes.length,
      sha256,
      recorded_at: new Date().toISOString(),
      captions,
      usable: captions !== null,
    };
    const saved = writeNewVersion(base);
    return { ok: true, version: saved.version, clipId, usable: captions !== null, captions };
  } catch {
    return { ok: false, error: 'save_failed' };
  }
}

/**
 * Add or change one clip's captions. Captions are required: a clip cannot be
 * used until it has them. Saves a new version.
 */
export function saveClipCaptions(input: { clipId: unknown; captions: unknown }): SaveResult {
  const clipId = typeof input.clipId === 'string' ? input.clipId.trim() : '';
  if (!CLIP_ID_PATTERN.test(clipId)) return { ok: false, error: 'clip_not_found' };
  const cleaned = cleanCaptions(input.captions);
  if (!cleaned.ok) return { ok: false, error: cleaned.error };
  if (cleaned.captions === null) return { ok: false, error: 'captions_required' };

  try {
    const base = cloneSnapshot(loadLatestForEdit());
    let found = false;
    for (const key of QUESTION_SET_KEYS) {
      const set = base.sets[key];
      if (!set) continue;
      for (const q of set.questions) {
        if (q.clip && q.clip.clip_id === clipId) {
          q.clip.captions = cleaned.captions;
          q.clip.usable = true;
          found = true;
        }
      }
    }
    if (!found) return { ok: false, error: 'clip_not_found' };
    const saved = writeNewVersion(base);
    return { ok: true, version: saved.version };
  } catch {
    return { ok: false, error: 'save_failed' };
  }
}
