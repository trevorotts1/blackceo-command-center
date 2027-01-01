/**
 * F35 guest receipt and progress: the one place this feature touches the
 * shared guest modules made by F24 (src/lib/guest/token.ts, session.ts,
 * state.ts). Access rules are theirs; this file only adds the expired-link
 * lookup F35 step 7 needs: support and a deletion request still work after
 * the interview link expires.
 *
 * A live link resolves through F24's resolveGuestPageAccess verbatim. When
 * that says invalid, this file asks token.ts for its own hashGuestToken and
 * reads the matching invitation row, read only, accepting only a genuinely
 * expired invitation. A replaced link is refused. SERVER ONLY.
 */

import type { NextRequest } from 'next/server';
import { getPodcastReadDb } from '@/lib/podcast/db';
import {
  getGuestInvitationById,
  hashGuestToken,
  parseGuestTime,
  verifyGuestToken,
  type GuestInvitation,
} from '@/lib/guest/token';
import { readGuestApiSession } from '@/lib/guest/session';
import { resolveGuestPageAccess } from '@/lib/guest/state';
import type { GuestInvitationRef } from './guest-progress-data';

export type GuestLinkState = 'ok' | 'exchange' | 'expired' | 'gone';

export interface GuestLink {
  state: GuestLinkState;
  invitation: GuestInvitationRef | null;
  /** Raw token that still has to be traded for a /guest session. */
  exchangeToken: string | null;
}

const GONE: GuestLink = { state: 'gone', invitation: null, exchangeToken: null };

function toRef(row: GuestInvitation): GuestInvitationRef {
  return {
    invitationId: row.invitation_id,
    jobId: row.job_id,
    contactId: row.contact_id,
    showName: row.show_name ?? null,
  };
}

function decodeSegment(segment: string | null | undefined): string {
  const raw = typeof segment === 'string' ? segment.trim() : '';
  if (!raw) return '';
  try {
    return decodeURIComponent(raw).trim();
  } catch {
    return raw;
  }
}

interface InvitationRow {
  invitation_id: string;
  job_id: string | null;
  contact_id: string | null;
  show_name: string | null;
  purpose: string | null;
  state: string | null;
  token_expires_at: string | null;
}

function readInvitationByTokenHash(tokenHash: string): InvitationRow | null {
  const db = getPodcastReadDb();
  if (!db) return null;
  try {
    const row = db
      .prepare(
        'SELECT invitation_id, job_id, contact_id, show_name, purpose, state, token_expires_at ' +
          'FROM podcast_invitations WHERE token_hash = ?',
      )
      .get(tokenHash) as InvitationRow | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

/**
 * The expired invitation behind a raw token, or null. Only a real, expired
 * interview or progress invitation qualifies: an unknown token, a replaced
 * link or any other row is null.
 */
function readExpiredInvitation(rawToken: string): GuestInvitationRef | null {
  if (rawToken.length < 16 || rawToken.length > 512) return null;
  const row = readInvitationByTokenHash(hashGuestToken(rawToken));
  if (!row || !row.job_id || !row.contact_id) return null;
  if (row.purpose !== 'interview' && row.purpose !== 'progress') return null;
  if (row.state === 'replaced') return null;
  const expires = parseGuestTime(row.token_expires_at);
  const expired = row.state === 'expired' || (expires !== null && expires.getTime() <= Date.now());
  if (!expired) return null;
  return {
    invitationId: row.invitation_id,
    jobId: row.job_id,
    contactId: row.contact_id,
    showName: row.show_name ?? null,
  };
}

/**
 * Resolve a /guest/<segment> address for the progress page:
 *   ok       - F24's access gate matched (live token with its session, or an
 *              invitation id with its session);
 *   exchange - a valid raw token with no session yet: trade it for a session
 *              with F24's /api/guest/session;
 *   expired  - the invitation exists and its link has expired (support and
 *              delete still work);
 *   gone     - unknown or replaced.
 */
export async function resolveGuestProgressLink(segment: string): Promise<GuestLink> {
  const access = await resolveGuestPageAccess(segment);
  if (access.kind === 'ok') {
    return { state: 'ok', invitation: toRef(access.invitation), exchangeToken: null };
  }
  if (access.kind === 'exchange') {
    return { state: 'exchange', invitation: null, exchangeToken: access.token };
  }
  const expired = readExpiredInvitation(decodeSegment(segment));
  if (expired) return { state: 'expired', invitation: expired, exchangeToken: null };
  return GONE;
}

/** A raw link token presented to an API route: live or expired, never replaced. */
export function resolveGuestTokenForDelete(rawToken: string | null | undefined): GuestLink {
  const token = decodeSegment(rawToken);
  if (token.length < 16 || token.length > 512) return GONE;
  const live = verifyGuestToken(token);
  if (live) return { state: 'ok', invitation: toRef(live), exchangeToken: null };
  const expired = readExpiredInvitation(token);
  if (expired) return { state: 'expired', invitation: expired, exchangeToken: null };
  return GONE;
}

/** API guard: a valid guest API session bound to its own live invitation. */
export function readGuestApiInvitation(req: NextRequest): GuestInvitationRef | null {
  const grant = readGuestApiSession(req);
  if (!grant) return null;
  const row = getGuestInvitationById(grant.invitationId);
  if (!row || row.invitation_id !== grant.invitationId) return null;
  return toRef(row);
}
