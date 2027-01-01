import { NextRequest, NextResponse } from 'next/server';
import { createHmac, randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { viewerFromRequest } from '@/lib/podcast/auth';
import { getPodcastReadDb, resolvePodcastClientId, resolvePodcastDbPath } from '@/lib/podcast/db';
import { getJob } from '@/lib/podcast/queries';
import type { PodcastJobRow } from '@/lib/podcast/types';
import type { RoundtableEventName } from '@/components/podcast/RoundtableRoster';
import {
  buildRoundtableView,
  checkRoundtableAction,
  resolveNewestRoundtableJob,
  unprovisionedView,
} from './_lib/roster';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'Cache-Control': 'no-store' };

const EVENT_SOURCE = 'podcast-event';
const ROUNDTABLE_EVENTS = new Set<RoundtableEventName>([
  'group_start',
  'group_extend',
  'guest_added',
  'group_close',
]);
const JOB_ID_PATTERN = /^pj_[A-Za-z0-9_-]{1,64}$/;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const TOKEN_OPERATOR_LABEL = 'operator-api-token';
const CLIENT_HOST_LABEL = 'host-dashboard';
const HOOK_TIMEOUT_MS = 5000;

function badRequest(error: string): NextResponse {
  return NextResponse.json({ error }, { status: 400, headers: NO_STORE });
}

/**
 * The box podcast hook: the gateway hooks ingress for this client's podcast
 * intake, the same target the recovery panel route posts to. Returns null
 * when the box has no client slug or hooks token yet; the event file still
 * stays on disk for the engine sweep to pick up.
 */
function resolveHookTarget(): { url: string; token: string } | null {
  const slug = (process.env.PODCAST_CLIENT_SLUG || '').trim();
  const token = (
    process.env.PODCAST_INTAKE_HOOK_SECRET ||
    process.env.PODCAST_INTAKE_HOOK_TOKEN ||
    ''
  ).trim();
  if (!slug || !token) return null;
  const rawGateway = process.env.OPENCLAW_GATEWAY_URL || 'http://127.0.0.1:18789';
  const gateway = rawGateway
    .replace(/^wss:\/\//, 'https://')
    .replace(/^ws:\/\//, 'http://')
    .replace(/\/+$/, '');
  return {
    url: `${gateway}/hooks/podcast-intake-${encodeURIComponent(slug)}`,
    token,
  };
}

/**
 * Post the saved event to the podcast hook. A failed post is not an error for
 * the caller: the event file stays in the events folder and the engine picks
 * it up later.
 */
async function postEventToHook(rawBody: string): Promise<boolean> {
  const target = resolveHookTarget();
  if (!target) return false;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${target.token}`,
  };
  const inboundSecret = process.env.PODCAST_INTAKE_INBOUND_SECRET;
  if (inboundSecret) {
    headers['X-Podcast-Intake-Signature'] =
      'sha256=' + createHmac('sha256', inboundSecret).update(rawBody, 'utf8').digest('hex');
  }
  try {
    const res = await fetch(target.url, {
      method: 'POST',
      headers,
      body: rawBody,
      cache: 'no-store',
      signal: AbortSignal.timeout(HOOK_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * GET /api/podcast/roundtable?job_id=<id>
 *
 * Host only, behind the Command Center login. Returns the roundtable roster
 * for one roundtable episode: the group, one row per guest (invitation,
 * answers, sample readiness, final delivery and a status), the top line and
 * who needs help, plus the engine preview from `group_record.py preview`
 * when Start now is eligible. No query parameter selects the newest
 * roundtable job for this box. Read only.
 */
export async function GET(req: NextRequest): Promise<NextResponse> {
  const viewer = viewerFromRequest(req);
  if (viewer.kind === 'none') {
    return NextResponse.json({ error: 'Access unavailable' }, { status: 401, headers: NO_STORE });
  }

  const rawJobId = req.nextUrl.searchParams.get('job_id');
  let requestedJobId: string | null = null;
  if (rawJobId !== null && rawJobId.trim() !== '') {
    const trimmed = rawJobId.trim();
    if (!JOB_ID_PATTERN.test(trimmed)) return badRequest('Invalid episode id.');
    requestedJobId = trimmed;
  }

  const db = getPodcastReadDb();
  const clientId = db ? resolvePodcastClientId(db) : null;
  if (!db || !clientId) {
    return NextResponse.json(unprovisionedView(), { headers: NO_STORE });
  }

  let job: PodcastJobRow | null = null;
  if (requestedJobId) {
    job = getJob(db, clientId, requestedJobId);
    if (!job) {
      return NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE });
    }
  } else {
    job = resolveNewestRoundtableJob(db, clientId);
  }

  const view = await buildRoundtableView(db, job);
  return NextResponse.json(view, { headers: NO_STORE });
}

/**
 * POST /api/podcast/roundtable { jobId, event, guest? }
 *
 * Host only. Sends one group event through the same event path the recovery
 * panel uses: the event is saved to events/<event_id>.json beside the job
 * database first, then posted to the podcast hook. The four events are
 * group_start, group_extend, guest_added and group_close. The route never
 * changes a job row and never messages a guest; the engine and Convert and
 * Flow act. A stale page is refused before anything is written.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const viewer = viewerFromRequest(req);
  if (viewer.kind === 'none') {
    return NextResponse.json({ error: 'Access unavailable' }, { status: 401, headers: NO_STORE });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest('Invalid request body.');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return badRequest('Invalid request body.');
  }
  const input = body as Record<string, unknown>;
  const jobId = typeof input.jobId === 'string' ? input.jobId.trim() : '';
  const eventName = typeof input.event === 'string' ? input.event.trim() : '';
  if (!JOB_ID_PATTERN.test(jobId)) return badRequest('Invalid episode id.');
  if (!ROUNDTABLE_EVENTS.has(eventName as RoundtableEventName)) {
    return badRequest('Unknown roundtable action.');
  }
  const event = eventName as RoundtableEventName;

  let guestData: { display_name: string; email?: string; phone?: string } | null = null;
  if (event === 'guest_added') {
    const rawGuest = input.guest;
    if (!rawGuest || typeof rawGuest !== 'object' || Array.isArray(rawGuest)) {
      return badRequest('Add the new guest name, email or mobile number.');
    }
    const g = rawGuest as Record<string, unknown>;
    const displayName = typeof g.displayName === 'string' ? g.displayName.trim() : '';
    const email = typeof g.email === 'string' ? g.email.trim() : '';
    const phone = typeof g.phone === 'string' ? g.phone.trim() : '';
    if (displayName.length < 1 || displayName.length > 120) {
      return badRequest('Enter the new guest name.');
    }
    if (email && (email.length > 254 || !EMAIL_PATTERN.test(email))) {
      return badRequest('Enter a valid email address, or leave it empty.');
    }
    const phoneDigits = phone.replace(/[\s().-]/g, '');
    if (phone && !/^\+?[0-9]{7,15}$/.test(phoneDigits)) {
      return badRequest('Enter a valid mobile number, or leave it empty.');
    }
    if (!email && !phone) {
      return badRequest('Enter an email address or a mobile number for the new guest.');
    }
    guestData = { display_name: displayName };
    if (email) guestData.email = email;
    if (phone) guestData.phone = phoneDigits;
  }

  const db = getPodcastReadDb();
  const clientId = db ? resolvePodcastClientId(db) : null;
  if (!db || !clientId) {
    return NextResponse.json(
      { error: 'The podcast engine has not been provisioned on this box yet.' },
      { status: 409, headers: NO_STORE }
    );
  }
  if (!getJob(db, clientId, jobId)) {
    return NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE });
  }

  const check = checkRoundtableAction(db, jobId, event);
  if (!check.ok) {
    return NextResponse.json(
      { error: check.error ?? 'This roundtable action is not available.' },
      { status: 409, headers: NO_STORE }
    );
  }

  // Who asked comes from the authenticated session, never the body.
  const by =
    viewer.kind === 'operator' ? (viewer.email ?? TOKEN_OPERATOR_LABEL) : CLIENT_HOST_LABEL;
  const at = new Date().toISOString();
  const eventId = 'roundtable-' + randomUUID();
  const data: Record<string, unknown> = { by };
  if (guestData) {
    data.display_name = guestData.display_name;
    if (guestData.email) data.email = guestData.email;
    if (guestData.phone) data.phone = guestData.phone;
  }
  const eventPayload = {
    source: EVENT_SOURCE,
    event_id: eventId,
    event,
    at,
    job_id: jobId,
    data,
  };
  const rawBody = JSON.stringify(eventPayload);
  const eventsDir = path.join(path.dirname(resolvePodcastDbPath()), 'events');
  try {
    fs.mkdirSync(eventsDir, { recursive: true });
    fs.writeFileSync(path.join(eventsDir, eventId + '.json'), rawBody + '\n', {
      encoding: 'utf8',
      flag: 'wx',
      mode: 0o600,
    });
  } catch {
    return NextResponse.json(
      { error: 'Could not queue the roundtable request.' },
      { status: 503, headers: NO_STORE }
    );
  }

  const forwarded = await postEventToHook(rawBody);

  return NextResponse.json(
    { accepted: true, eventId, event, at, jobId, by, forwarded },
    { headers: NO_STORE }
  );
}
