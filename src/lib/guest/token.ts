/**
 * Podcast guest mini app (F24): private invitation token lookup.
 *
 * A private guest link carries a random token minted by the podcast engine
 * (podcast_state.py invitation create). Only the token's sha256 is stored, in
 * podcast_invitations.token_hash. This module hashes the presented token and
 * looks it up READ ONLY: it never writes the invitations table and never logs
 * the token. A valid token resolves to exactly one invitation row, which is
 * tied to one show, one guest and one purpose. A missing, unknown, expired or
 * replaced token resolves to null.
 */

import { createHash } from 'crypto';
import { getPodcastReadDb } from '@/lib/podcast/db';

export type GuestInvitationPurpose = 'interview' | 'progress';

export interface GuestInvitation {
  invitation_id: string;
  job_id: string;
  contact_id: string;
  show_name: string | null;
  product: string | null;
  purpose: GuestInvitationPurpose;
  token_hash: string;
  token_expires_at: string | null;
  state: string;
  question_set_version: string | null;
  created_at: string | null;
  updated_at: string | null;
}

const INVITATION_COLUMNS =
  'invitation_id, job_id, contact_id, show_name, product, purpose, token_hash, ' +
  'token_expires_at, state, question_set_version, created_at, updated_at';

/** sha256 of a raw invitation token, as stored in podcast_invitations.token_hash. */
export function hashGuestToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

/**
 * Parse an engine timestamp (SQLite datetime('now') is UTC with no zone
 * suffix; ISO strings carry one). Returns null for anything unreadable.
 */
export function parseGuestTime(value: string | null | undefined): Date | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const normalized = trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T');
  const withZone = /Z$|[+-]\d{2}:?\d{2}$/.test(normalized) ? normalized : normalized + 'Z';
  const parsed = new Date(withZone);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function isLiveInvitation(row: GuestInvitation, now: number): boolean {
  if (row.state === 'replaced' || row.state === 'expired') return false;
  const expires = parseGuestTime(row.token_expires_at);
  if (!expires || expires.getTime() <= now) return false;
  if (!row.job_id || !row.contact_id) return false;
  return row.purpose === 'interview' || row.purpose === 'progress';
}

/** Read one invitation row by its raw link token. Read only. */
export function verifyGuestToken(rawToken: unknown): GuestInvitation | null {
  if (typeof rawToken !== 'string') return null;
  const token = rawToken.trim();
  if (token.length < 16 || token.length > 512) return null;
  const db = getPodcastReadDb();
  if (!db) return null;
  let row: GuestInvitation | undefined;
  try {
    row = db
      .prepare(`SELECT ${INVITATION_COLUMNS} FROM podcast_invitations WHERE token_hash = ?`)
      .get(hashGuestToken(token)) as GuestInvitation | undefined;
  } catch {
    // The engine has not created the invitations table yet: no valid token.
    return null;
  }
  if (!row) return null;
  return isLiveInvitation(row, Date.now()) ? row : null;
}

/**
 * Read one invitation row by its invitation id. Used for the guest area
 * address `/guest/<invitation_id>`, which is reachable only while the caller
 * already holds a valid /guest session for that same invitation. Read only.
 */
export function getGuestInvitationById(invitationId: unknown): GuestInvitation | null {
  if (typeof invitationId !== 'string') return null;
  const id = invitationId.trim();
  if (id.length < 8 || id.length > 128) return null;
  const db = getPodcastReadDb();
  if (!db) return null;
  let row: GuestInvitation | undefined;
  try {
    row = db
      .prepare(`SELECT ${INVITATION_COLUMNS} FROM podcast_invitations WHERE invitation_id = ?`)
      .get(id) as GuestInvitation | undefined;
  } catch {
    return null;
  }
  if (!row) return null;
  return isLiveInvitation(row, Date.now()) ? row : null;
}
