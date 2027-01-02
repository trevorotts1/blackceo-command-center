/**
 * Podcast guest mini app (F24): guest page access and read-only progress.
 *
 * resolveGuestPageAccess decides what a /guest/<segment> URL is allowed to
 * show:
 *   - a valid raw invitation token with no matching session is the FIRST VALID
 *     OPEN: the page sends the browser to /api/guest/session to trade the
 *     token for the 2 hour session cookie (the token goes in the request
 *     body, never in a log);
 *   - a valid token that matches the current session renders the page;
 *   - the connect screen lands on /guest/<invitation_id> with a valid session
 *     and no raw token (the raw token only ever lived in the text or email);
 *   - anything else is an expired, replaced or unknown link.
 */

import fs from 'fs';
import path from 'path';
import { getPodcastReadDb, resolvePodcastDbPath } from '@/lib/podcast/db';
import { verifyGuestToken, getGuestInvitationById, type GuestInvitation } from './token';
import { readGuestPageSession } from './session';

export type GuestPageAccess =
  | { kind: 'ok'; invitation: GuestInvitation }
  | { kind: 'exchange'; token: string }
  | { kind: 'invalid' };

/**
 * Last-resort question count when neither the answers file nor the caller's
 * real question set gives one. Callers that know the guest's question set
 * (loadGuestQuestionContext) pass its length instead.
 */
export const GUEST_DEFAULT_QUESTION_TOTAL = 3;

function safeSegmentId(value: string): boolean {
  return /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

export async function resolveGuestPageAccess(segment: string): Promise<GuestPageAccess> {
  const raw = decodeSegment(segment ?? '').trim();
  if (!raw) return { kind: 'invalid' };
  const session = await readGuestPageSession();

  const byToken = verifyGuestToken(raw);
  if (byToken) {
    if (session && session.invitationId === byToken.invitation_id) {
      return { kind: 'ok', invitation: byToken };
    }
    return { kind: 'exchange', token: raw };
  }

  if (session && session.invitationId === raw) {
    const byId = getGuestInvitationById(raw);
    if (byId && byId.invitation_id === raw) return { kind: 'ok', invitation: byId };
  }
  return { kind: 'invalid' };
}

/**
 * The guest's own live interview invitation for this job and contact, or null.
 * A progress-purpose link holds a session for its own row; the interview for
 * the same guest and episode is the one that opens the question and voice
 * screens. Read only.
 */
export function findInterviewInvitationForGuest(
  jobId: string | null,
  contactId: string | null,
): GuestInvitation | null {
  if (!jobId || !contactId) return null;
  const db = getPodcastReadDb();
  if (!db) return null;
  try {
    const rows = db
      .prepare(
        'SELECT invitation_id FROM podcast_invitations ' +
          "WHERE job_id = ? AND contact_id = ? AND purpose = 'interview' " +
          'ORDER BY created_at DESC',
      )
      .all(jobId, contactId) as Array<{ invitation_id: string }>;
    for (const row of rows) {
      const invitation = getGuestInvitationById(row.invitation_id);
      if (invitation && invitation.purpose === 'interview') return invitation;
    }
    return null;
  } catch {
    return null;
  }
}

export interface GuestAnswersProgress {
  answered: number;
  total: number;
}

function countSavedAnswers(parsed: unknown): { answered: number | null; total: number | null } {
  if (Array.isArray(parsed)) return { answered: parsed.length, total: null };
  if (!parsed || typeof parsed !== 'object') return { answered: null, total: null };
  const record = parsed as Record<string, unknown>;
  let answered: number | null = null;
  if (Array.isArray(record.answers)) answered = record.answers.length;
  else if (record.answers && typeof record.answers === 'object') {
    answered = Object.keys(record.answers as Record<string, unknown>).length;
  } else if (Array.isArray(record.saved)) {
    answered = record.saved.length;
  }
  let total: number | null = null;
  for (const key of ['question_count', 'total_questions', 'total']) {
    const value = record[key];
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      total = Math.floor(value);
      break;
    }
  }
  return { answered, total };
}

/**
 * How many questions are saved for this invitation. Reads the answers file
 * F52 writes at guest-answers/<invitation_id>.json beside the job database
 * (read only; a missing file means none saved yet). Until the file carries a
 * count, the total is the guest's real question-set size, passed by the caller
 * from loadGuestQuestionContext; GUEST_DEFAULT_QUESTION_TOTAL is only the last
 * resort when the caller has none.
 */
export function readGuestAnswersProgress(
  invitationId: string,
  questionTotal: number = GUEST_DEFAULT_QUESTION_TOTAL,
): GuestAnswersProgress {
  const fallbackTotal =
    Number.isFinite(questionTotal) && questionTotal > 0
      ? Math.floor(questionTotal)
      : GUEST_DEFAULT_QUESTION_TOTAL;
  if (!safeSegmentId(invitationId)) return { answered: 0, total: fallbackTotal };
  try {
    const file = path.join(path.dirname(resolvePodcastDbPath()), 'guest-answers', `${invitationId}.json`);
    if (!fs.existsSync(file)) return { answered: 0, total: fallbackTotal };
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown;
    const { answered, total } = countSavedAnswers(parsed);
    const resolvedTotal = total ?? fallbackTotal;
    const resolvedAnswered = Math.max(0, Math.min(answered ?? 0, resolvedTotal));
    return { answered: resolvedAnswered, total: resolvedTotal };
  } catch {
    return { answered: 0, total: fallbackTotal };
  }
}

/** The Roundtable deadline for this job (podcast_groups.deadline_at), or null. Read only. */
export function readGuestRoundtableDeadline(jobId: string | null): string | null {
  if (!jobId) return null;
  const db = getPodcastReadDb();
  if (!db) return null;
  try {
    const row = db
      .prepare('SELECT deadline_at FROM podcast_groups WHERE job_id = ? ORDER BY created_at DESC LIMIT 1')
      .get(jobId) as { deadline_at: string | null } | undefined;
    return row?.deadline_at ?? null;
  } catch {
    return null;
  }
}
