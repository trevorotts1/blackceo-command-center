/**
 * Podcast guest mini app (F24): the short guest session.
 *
 * A guest has no Command Center login. On the first valid open of a private
 * invitation link the raw link token is traded for a signed session that lasts
 * 2 hours (SPEC section 3, guest session) and works only under the guest area:
 * one cookie is scoped to the /guest pages and one to the /api/guest routes,
 * so the session is never sent to any other Command Center route. The raw
 * token is never logged; only the invitation ID is.
 *
 * The session grant is an HMAC-signed value bound to one invitation id. It is
 * re-checked against the invitation row on every use, so a replaced or expired
 * invitation stops working at once.
 */

import { createHmac, timingSafeEqual } from 'crypto';
import { cookies } from 'next/headers';
import type { NextRequest, NextResponse } from 'next/server';
import Database from 'better-sqlite3';
import fs from 'fs';
import { getPodcastReadDb, resolvePodcastDbPath } from '@/lib/podcast/db';
import { parseGuestTime, type GuestInvitation } from './token';
import { voiceRuleNumber } from './voice';

/** Page-tree cookie: sent only to /guest and what is under it. */
export const GUEST_SESSION_COOKIE = 'pg_session';
/** JSON-route cookie: sent only to /api/guest and what is under it. */
export const GUEST_API_SESSION_COOKIE = 'pg_api_session';

export const GUEST_PAGE_PATH = '/guest';
export const GUEST_API_PATH = '/api/guest';

/** SPEC section 3 timing table: Guest session, 2 hours; read from voice-rules.json when present. */
export const GUEST_SESSION_TTL_SECONDS = Math.round(voiceRuleNumber('guest_session_hours', 2) * 60 * 60);

/** SPEC section 3 timing table: a fresh invitation is servable from connect for 15 minutes. */
export const CONNECT_INVITATION_WINDOW_MINUTES = 15;

const GRANT_PURPOSE = 'guest-session';

export interface GuestSessionGrant {
  invitationId: string;
  exp: number;
}

function sessionSecret(): string | null {
  const value =
    process.env.GUEST_SESSION_SECRET ||
    process.env.MC_TENANT_SESSION_SECRET ||
    process.env.MC_INTERVIEW_COOKIE_SECRET ||
    process.env.MC_API_TOKEN ||
    process.env.WEBHOOK_SECRET;
  if (!value || value.length < 16) return null;
  return value;
}

/** True when a signing secret is configured; false means no session can be issued (fail closed). */
export function guestSessionConfigured(): boolean {
  return sessionSecret() !== null;
}

function sign(payload: string, secret: string): string {
  return createHmac('sha256', secret).update(payload, 'utf8').digest('base64url');
}

/** Sign a 2 hour session value for one invitation. Null when no signing secret is set. */
export function signGuestSession(invitationId: string, nowMs: number = Date.now()): string | null {
  const secret = sessionSecret();
  if (!secret) return null;
  const grant = {
    purpose: GRANT_PURPOSE,
    invitationId,
    exp: Math.floor(nowMs / 1000) + GUEST_SESSION_TTL_SECONDS,
  };
  const payload = Buffer.from(JSON.stringify(grant), 'utf8').toString('base64url');
  return `${payload}.${sign(payload, secret)}`;
}

/** Verify a session cookie value. Returns null for a forged, malformed or expired value. */
export function verifyGuestSession(value: string | null | undefined, nowMs: number = Date.now()): GuestSessionGrant | null {
  if (!value || typeof value !== 'string') return null;
  const secret = sessionSecret();
  if (!secret) return null;
  const dot = value.lastIndexOf('.');
  if (dot <= 0) return null;
  const payload = value.slice(0, dot);
  const presented = value.slice(dot + 1);
  const expected = sign(payload, secret);
  const a = Buffer.from(presented, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  try {
    const grant = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as Partial<
      GuestSessionGrant & { purpose?: string }
    >;
    if (grant.purpose !== GRANT_PURPOSE) return null;
    if (typeof grant.invitationId !== 'string' || !grant.invitationId) return null;
    if (typeof grant.exp !== 'number' || !Number.isFinite(grant.exp)) return null;
    if (grant.exp * 1000 <= nowMs) return null;
    return { invitationId: grant.invitationId, exp: grant.exp };
  } catch {
    return null;
  }
}

/**
 * Attach the guest session to a response: the same signed value scoped to the
 * /guest pages and to the /api/guest routes. Nothing else ever receives it.
 * Returns false when no signing secret is configured (fail closed).
 */
export function setGuestSessionCookies(res: NextResponse, invitationId: string): boolean {
  const value = signGuestSession(invitationId);
  if (!value) return false;
  const base = {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    maxAge: GUEST_SESSION_TTL_SECONDS,
  };
  res.cookies.set(GUEST_SESSION_COOKIE, value, { ...base, path: GUEST_PAGE_PATH });
  res.cookies.set(GUEST_API_SESSION_COOKIE, value, { ...base, path: GUEST_API_PATH });
  return true;
}

/** Reader for server components under /guest. */
export async function readGuestPageSession(): Promise<GuestSessionGrant | null> {
  const store = await cookies();
  return verifyGuestSession(store.get(GUEST_SESSION_COOKIE)?.value);
}

/** Reader for route handlers under /api/guest. */
export function readGuestApiSession(req: NextRequest): GuestSessionGrant | null {
  const store = req.cookies;
  return verifyGuestSession(
    store.get(GUEST_API_SESSION_COOKIE)?.value ?? store.get(GUEST_SESSION_COOKIE)?.value,
  );
}

/** Log a session open with the invitation ID only. The token is never logged. */
export function logGuestInvitationOpened(invitationId: string): void {
  console.info('[guest] invitation session opened', invitationId);
}

/* ------------------------------------------------------------------ */
/* Invitation state: first open wins                                   */
/* ------------------------------------------------------------------ */

let guestWriteDb: Database.Database | null = null;

const WRITE_VERBS = /^\s*(insert|update|delete|replace|create|drop|alter|vacuum|attach|pragma)\b/i;
const ALLOWED_WRITE = /^\s*update\s+podcast_invitations\b/i;

/**
 * Guard on the one guest write handle. The Command Center never changes a job
 * row (F24 step 15): every write here must be an UPDATE of
 * podcast_invitations, which is the single "first open wins" state change.
 */
function assertGuestStatementAllowed(sql: string): void {
  if (!WRITE_VERBS.test(sql)) return;
  if (!ALLOWED_WRITE.test(sql)) {
    throw new Error('Guest session writes are limited to podcast_invitations (never a job row).');
  }
}

function getGuestWriteDb(): Database.Database | null {
  if (guestWriteDb) {
    try {
      guestWriteDb.prepare('SELECT 1').get();
      return guestWriteDb;
    } catch {
      try { guestWriteDb.close(); } catch { /* already dead */ }
      guestWriteDb = null;
    }
  }
  const dbPath = resolvePodcastDbPath();
  if (!fs.existsSync(dbPath)) return null;
  try {
    const raw = new Database(dbPath, { fileMustExist: true });
    raw.pragma('busy_timeout = 5000');
    const originalPrepare = raw.prepare.bind(raw);
    (raw as unknown as { prepare: (sql: string) => unknown }).prepare = (sql: string) => {
      assertGuestStatementAllowed(sql);
      return originalPrepare(sql);
    };
    const originalExec = raw.exec.bind(raw);
    (raw as unknown as { exec: (sql: string) => unknown }).exec = (sql: string) => {
      assertGuestStatementAllowed(sql);
      return originalExec(sql);
    };
    guestWriteDb = raw;
    return guestWriteDb;
  } catch {
    return null;
  }
}

/**
 * Mark the invitation opened. Only the first caller can move an invitation
 * out of created/sent, so when two tabs ask at once exactly one wins.
 */
export function markInvitationOpened(invitationId: string): boolean {
  const db = getGuestWriteDb();
  if (!db) return false;
  try {
    const result = db
      .prepare(
        "UPDATE podcast_invitations SET state = 'opened', updated_at = datetime('now') " +
          "WHERE invitation_id = ? AND state IN ('created', 'sent')",
      )
      .run(invitationId);
    return result.changes > 0;
  } catch {
    return false;
  }
}

const CONNECT_COLUMNS =
  'invitation_id, job_id, contact_id, show_name, product, purpose, token_hash, ' +
  'token_expires_at, state, question_set_version, created_at, updated_at';

/**
 * The invitation the connect screen may serve: for this contact, created in
 * the last 15 minutes, still in created/sent (never opened) and not expired.
 * Read only: the caller then races markInvitationOpened for first open.
 */
export function findConnectInvitation(contactId: string, nowMs: number = Date.now()): GuestInvitation | null {
  const id = typeof contactId === 'string' ? contactId.trim() : '';
  if (id.length < 4 || id.length > 128) return null;
  const db = getPodcastReadDb();
  if (!db) return null;
  try {
    const row = db
      .prepare(
        `SELECT ${CONNECT_COLUMNS} FROM podcast_invitations
          WHERE contact_id = ? AND purpose = 'interview'
            AND state IN ('created', 'sent')
            AND created_at >= datetime('now', '-${CONNECT_INVITATION_WINDOW_MINUTES} minutes')
          ORDER BY created_at DESC LIMIT 1`,
      )
      .get(id) as GuestInvitation | undefined;
    if (!row) return null;
    const expires = parseGuestTime(row.token_expires_at);
    if (!expires || expires.getTime() <= nowMs) return null;
    return row;
  } catch {
    return null;
  }
}
