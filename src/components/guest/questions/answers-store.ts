/**
 * Guest answers file: `guest-answers/<invitation_id>.json` beside the job
 * database (the same folder the engine keeps podcast-engine.db in).
 *
 * The Command Center never writes a job row. This file plus the events the
 * answers route sends are the whole record a guest leaves here. Answers are
 * stored verbatim as data; nothing reads them as instructions.
 *
 * Writes are atomic (temp file in the same folder, mode 600, then rename) so
 * a dropped connection can never leave a half-written answers file.
 */

import fs from 'fs';
import path from 'path';
import { resolvePodcastDbPath } from '@/lib/podcast/db';

export interface GuestAnswerEntry {
  question_id: string;
  question: string;
  answer: string;
  saved_at: string;
}

export interface GuestAnswersFile {
  invitation_id: string;
  job_id: string;
  contact_id: string;
  product: string;
  question_set_version: string;
  /** How many questions this guest was asked; read by the invitation home. */
  total_questions: number;
  pronunciation_hint: string | null;
  answers: GuestAnswerEntry[];
  updated_at: string;
}

const INVITATION_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

export function guestAnswersDir(): string {
  return path.join(path.dirname(resolvePodcastDbPath()), 'guest-answers');
}

/** File path for one invitation, or null when the id is not a safe path piece. */
export function guestAnswersFilePath(invitationId: string): string | null {
  if (!INVITATION_ID_PATTERN.test(invitationId)) return null;
  return path.join(guestAnswersDir(), `${invitationId}.json`);
}

export type ReadGuestAnswersResult =
  | { ok: true; data: GuestAnswersFile | null }
  | { ok: false; error: 'unreadable' | 'invalid_invitation_id' };

function normalizeFile(raw: unknown, invitationId: string): GuestAnswersFile | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const answers: GuestAnswerEntry[] = [];
  if (Array.isArray(record.answers)) {
    for (const item of record.answers) {
      if (!item || typeof item !== 'object') continue;
      const row = item as Record<string, unknown>;
      if (typeof row.question_id !== 'string' || typeof row.answer !== 'string') continue;
      answers.push({
        question_id: row.question_id,
        question: typeof row.question === 'string' ? row.question : '',
        answer: row.answer,
        saved_at: typeof row.saved_at === 'string' ? row.saved_at : '',
      });
    }
  }
  return {
    invitation_id: typeof record.invitation_id === 'string' ? record.invitation_id : invitationId,
    job_id: typeof record.job_id === 'string' ? record.job_id : '',
    contact_id: typeof record.contact_id === 'string' ? record.contact_id : '',
    product: typeof record.product === 'string' ? record.product : '',
    question_set_version: typeof record.question_set_version === 'string' ? record.question_set_version : '',
    total_questions:
      typeof record.total_questions === 'number' && Number.isFinite(record.total_questions)
        ? Math.floor(record.total_questions)
        : answers.length,
    pronunciation_hint: typeof record.pronunciation_hint === 'string' ? record.pronunciation_hint : null,
    answers,
    updated_at: typeof record.updated_at === 'string' ? record.updated_at : '',
  };
}

/**
 * Read the answers file for one invitation. Missing is a normal first visit
 * (data null). A file that exists but cannot be parsed is an error, never a
 * silent empty answer list, so a later save refuses to overwrite it.
 */
export function readGuestAnswers(invitationId: string): ReadGuestAnswersResult {
  const file = guestAnswersFilePath(invitationId);
  if (!file) return { ok: false, error: 'invalid_invitation_id' };
  if (!fs.existsSync(file)) return { ok: true, data: null };
  try {
    const text = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(text) as unknown;
    const data = normalizeFile(parsed, invitationId);
    if (!data) return { ok: false, error: 'unreadable' };
    return { ok: true, data };
  } catch {
    return { ok: false, error: 'unreadable' };
  }
}

/** Atomic save. Returns false when the write failed; the old file stays intact. */
export function writeGuestAnswers(invitationId: string, data: GuestAnswersFile): boolean {
  const file = guestAnswersFilePath(invitationId);
  if (!file) return false;
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${invitationId}.${process.pid}.${Date.now()}.tmp`);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const body = JSON.stringify(data, null, 2);
    fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, file);
    return true;
  } catch {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      /* temp file cleanup is best effort */
    }
    return false;
  }
}

/** Answers keyed by question id for the screen's resume logic. */
export function answersByQuestion(data: GuestAnswersFile | null): Record<string, string> {
  const map: Record<string, string> = {};
  if (!data) return map;
  for (const entry of data.answers) {
    map[entry.question_id] = entry.answer;
  }
  return map;
}
