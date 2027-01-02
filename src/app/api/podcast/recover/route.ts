import { NextRequest, NextResponse } from 'next/server';
import { createHmac, randomUUID } from 'crypto';
import fs from 'fs';
import path from 'path';
import { viewerFromRequest } from '@/lib/podcast/auth';
import { getPodcastReadDb, resolvePodcastClientId, resolvePodcastDbPath } from '@/lib/podcast/db';
import { getJob } from '@/lib/podcast/queries';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'Cache-Control': 'no-store' };

const EVENT_SOURCE = 'podcast-event';
const EVENT_NAME = 'recover_requested';
const RECOVERY_ACTIONS = new Set(['resume_upload', 'refresh_link', 'resend_delivery']);
const JOB_ID_PATTERN = /^pj_[A-Za-z0-9_-]+$/;
const CASE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const TOKEN_OPERATOR_LABEL = 'operator-api-token';
const HOOK_TIMEOUT_MS = 5000;

function badRequest(error: string): NextResponse {
  return NextResponse.json({ error }, { status: 400, headers: NO_STORE });
}

/**
 * The box podcast hook: the gateway hooks ingress for this client's podcast
 * intake. Returns null when the box has no client slug or hooks token yet;
 * the event file still stays on disk for the engine sweep to pick up.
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
 * POST /api/podcast/recover { jobId, caseId, action }
 *
 * Operator only. Sends the event recover_requested with the case, the action
 * and who asked. The event is saved to events/<event_id>.json beside the job
 * database first, then posted to the podcast hook. This route never changes a
 * job row and never messages a guest. The engine and Convert and Flow act.
 * A case that does not belong to the job is refused before anything is queued.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const viewer = viewerFromRequest(req);
  if (viewer.kind !== 'operator') {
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
  const caseId = typeof input.caseId === 'string' ? input.caseId.trim() : '';
  const action = typeof input.action === 'string' ? input.action.trim() : '';
  if (!JOB_ID_PATTERN.test(jobId)) return badRequest('Invalid episode id.');
  if (!CASE_ID_PATTERN.test(caseId)) return badRequest('Invalid case id.');
  if (!RECOVERY_ACTIONS.has(action)) return badRequest('Unknown recovery action.');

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
  // The engine recovers the case's own job, so a case that belongs to another
  // episode is refused here rather than bringing a different episode back.
  let caseRow: { job_id: string | null } | undefined;
  try {
    caseRow = db
      .prepare('SELECT job_id FROM podcast_cases WHERE case_id = ?')
      .get(caseId) as { job_id: string | null } | undefined;
  } catch {
    caseRow = undefined;
  }
  if (!caseRow) {
    return NextResponse.json({ error: 'Not found' }, { status: 404, headers: NO_STORE });
  }
  if (caseRow.job_id !== jobId) {
    return badRequest('The case does not belong to this episode.');
  }

  // Who asked comes from the authenticated operator session, never the body.
  const by = viewer.email ?? TOKEN_OPERATOR_LABEL;
  const at = new Date().toISOString();
  const eventId = 'recover-' + randomUUID();
  const event = {
    source: EVENT_SOURCE,
    event_id: eventId,
    event: EVENT_NAME,
    at,
    job_id: jobId,
    data: { case_id: caseId, action, by },
  };
  const rawBody = JSON.stringify(event);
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
      { error: 'Could not queue the recovery request.' },
      { status: 503, headers: NO_STORE }
    );
  }

  const forwarded = await postEventToHook(rawBody);

  return NextResponse.json(
    { accepted: true, eventId, event: EVENT_NAME, at, caseId, action, by, forwarded },
    { headers: NO_STORE }
  );
}
