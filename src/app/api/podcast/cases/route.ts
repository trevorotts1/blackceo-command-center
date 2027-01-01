import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { getPodcastReadDb, resolvePodcastClientId, resolvePodcastDbPath } from '@/lib/podcast/db';
import { viewerFromRequest } from '@/lib/podcast/auth';
import {
  groupCases,
  listCases,
  toClientCase,
  toOperatorCase,
  viewerIdentity,
  visibleCases,
} from '@/lib/podcast/cases';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'Cache-Control': 'no-store' };

/** The fixed event contract (SPEC line 571); these literals are the event door. */
const EVENT_SOURCE = 'podcast-event';
const ACK_EVENT = 'case_acknowledged';

// Sender-made event ids become file names: alphanumeric start, no separators,
// no dot-dot path, bounded length. Multiple acknowledgments add -1 -2 suffixes.
const EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,120}$/;
const FINAL_EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{2,127}$/;
// Case ids come from journey.py (ULID-like) or intake reconcile (hex); they
// never become file names, so allow the common id punctuation only.
const CASE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:@+=-]{0,127}$/;
const MAX_ACK_CASES = 50;

/**
 * GET /api/podcast/cases
 * Open cases grouped by client, show and cause. Operator sessions get every
 * field; client sessions get only their own client's rows through the strict
 * client whitelist (no clientId, clientLabel, contactId, source or costs).
 * The cases table missing is an honest outage: available and dataAvailable
 * false with an empty list, never a pretend zero.
 */
export function GET(req: NextRequest): NextResponse {
  const viewer = viewerFromRequest(req);
  if (viewer.kind === 'none') {
    return NextResponse.json(
      { error: 'Access unavailable', available: false, dataAvailable: false },
      { status: 401, headers: NO_STORE }
    );
  }
  const db = getPodcastReadDb();
  const clientId = db ? resolvePodcastClientId(db) : null;
  const identity = viewerIdentity(viewer, db, clientId);
  const read = listCases(db, clientId);
  if (!read.available) {
    return NextResponse.json(
      {
        available: false,
        dataAvailable: false,
        viewerKind: identity.kind,
        viewerName: identity.name,
        generatedAt: new Date().toISOString(),
        total: 0,
        groups: [],
        cases: [],
        reason: read.reason,
      },
      { headers: NO_STORE }
    );
  }
  const operator = viewer.kind === 'operator';
  const visible = visibleCases(read.cases, operator ? 'operator' : 'client', clientId);
  const cases = visible.map((c) => (operator ? toOperatorCase(c) : toClientCase(c)));
  const groups = groupCases(cases, operator ? 'operator' : 'client');
  return NextResponse.json(
    {
      available: true,
      dataAvailable: true,
      viewerKind: identity.kind,
      viewerName: identity.name,
      generatedAt: new Date().toISOString(),
      total: cases.length,
      groups,
      cases,
      reason: null,
    },
    { headers: NO_STORE }
  );
}

interface ParsedAck {
  ok: true;
  eventId: string;
  at: string;
  caseIds: string[];
}

interface FailedAck {
  ok: false;
  error: string;
}

/**
 * Validate the shared-contract event body a sender posts to acknowledge.
 * Accepts data.case_id (one case) or data.case_ids (one or more cases); the
 * route writes one event file per case with data.case_id per the F43
 * journey.py case ack contract. The posted data.by is ignored: the route
 * re-derives the viewer name from the authenticated session.
 */
function parseAckBody(raw: unknown): ParsedAck | FailedAck {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Event body must be a JSON object' };
  }
  const body = raw as Record<string, unknown>;
  if (body.source !== EVENT_SOURCE) return { ok: false, error: 'Unknown event source' };
  if (body.event !== ACK_EVENT) return { ok: false, error: 'Unknown event name' };
  const eventId = typeof body.event_id === 'string' ? body.event_id : '';
  if (!EVENT_ID_RE.test(eventId)) return { ok: false, error: 'Invalid event_id' };
  const at = typeof body.at === 'string' ? body.at : '';
  if (!at || Number.isNaN(Date.parse(at))) return { ok: false, error: 'Invalid event time' };
  const data = body.data;
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, error: 'Missing event data' };
  }
  const d = data as Record<string, unknown>;
  const ids: string[] = [];
  if (typeof d.case_id === 'string') ids.push(d.case_id);
  if (Array.isArray(d.case_ids)) {
    for (const item of d.case_ids) {
      if (typeof item === 'string') ids.push(item);
    }
  }
  if (ids.length === 0) return { ok: false, error: 'No case to acknowledge' };
  const unique: string[] = [];
  for (const id of ids) {
    if (!CASE_ID_RE.test(id)) return { ok: false, error: 'Invalid case id' };
    if (!unique.includes(id)) unique.push(id);
  }
  if (unique.length > MAX_ACK_CASES) return { ok: false, error: 'Too many cases in one acknowledgment' };
  return { ok: true, eventId, at, caseIds: unique };
}

function isInside(dir: string, file: string): boolean {
  const resolvedDir = path.resolve(dir);
  const resolvedFile = path.resolve(file);
  return resolvedFile.startsWith(resolvedDir + path.sep);
}

/**
 * POST /api/podcast/cases
 * Acknowledge one or more open cases. The body is the shared-contract event
 * object (source podcast-event, event_id from the sender, event
 * case_acknowledged, at, data). The route validates it, re-derives the viewer
 * name from the session, and saves the event file events/<event_id>.json
 * beside the job database before anything acts on it (F42 job_events handles
 * it once). Only cases visible to this viewer may be acknowledged. It never
 * writes a job row.
 */
export async function POST(req: NextRequest): Promise<NextResponse> {
  const viewer = viewerFromRequest(req);
  if (viewer.kind === 'none') {
    return NextResponse.json({ ok: false, error: 'Access unavailable' }, { status: 401, headers: NO_STORE });
  }
  let raw: unknown;
  try {
    raw = await req.json();
  } catch {
    raw = null;
  }
  const parsed = parseAckBody(raw);
  if (!parsed.ok) {
    return NextResponse.json({ ok: false, error: parsed.error }, { status: 400, headers: NO_STORE });
  }

  const db = getPodcastReadDb();
  const clientId = db ? resolvePodcastClientId(db) : null;
  const identity = viewerIdentity(viewer, db, clientId);
  if (!identity.name) {
    return NextResponse.json({ ok: false, error: 'Access unavailable' }, { status: 401, headers: NO_STORE });
  }

  const read = listCases(db, clientId);
  if (!read.available) {
    return NextResponse.json(
      { ok: false, error: 'Cases are not available yet' },
      { status: 503, headers: NO_STORE }
    );
  }
  const operator = viewer.kind === 'operator';
  const visible = visibleCases(read.cases, operator ? 'operator' : 'client', clientId);
  const byId = new Map(visible.map((c) => [c.caseId, c] as const));
  for (const id of parsed.caseIds) {
    // An unknown or another client's case is refused the same way: not found.
    if (!byId.has(id)) {
      return NextResponse.json({ ok: false, error: 'Not found' }, { status: 404, headers: NO_STORE });
    }
  }

  // Already acknowledged cases need no second event (handled once).
  const toAck = parsed.caseIds.filter((id) => byId.get(id)?.state !== 'acknowledged');
  for (let i = 0; i < toAck.length; i += 1) {
    const eventId = toAck.length === 1 ? parsed.eventId : `${parsed.eventId}-${i + 1}`;
    if (!FINAL_EVENT_ID_RE.test(eventId)) {
      return NextResponse.json({ ok: false, error: 'Invalid event_id' }, { status: 400, headers: NO_STORE });
    }
  }

  const eventsDir = path.join(path.dirname(resolvePodcastDbPath()), 'events');
  const doneDir = path.join(eventsDir, 'done');
  const eventIds: string[] = [];
  try {
    if (toAck.length > 0) fs.mkdirSync(eventsDir, { recursive: true });
    for (let i = 0; i < toAck.length; i += 1) {
      const c = byId.get(toAck[i]);
      if (!c) continue;
      const eventId = toAck.length === 1 ? parsed.eventId : `${parsed.eventId}-${i + 1}`;
      const pendingPath = path.join(eventsDir, `${eventId}.json`);
      const donePath = path.join(doneDir, `${eventId}.json`);
      if (!isInside(eventsDir, pendingPath) || !isInside(doneDir, donePath)) {
        return NextResponse.json({ ok: false, error: 'Invalid event_id' }, { status: 400, headers: NO_STORE });
      }
      // A pending or already done event with this id is never handled twice.
      if (fs.existsSync(pendingPath) || fs.existsSync(donePath)) {
        eventIds.push(eventId);
        continue;
      }
      const event: Record<string, unknown> = {
        source: EVENT_SOURCE,
        event_id: eventId,
        event: ACK_EVENT,
        at: parsed.at,
        data: { case_id: c.caseId, by: identity.name },
      };
      if (c.jobId) event.job_id = c.jobId;
      try {
        fs.writeFileSync(pendingPath, JSON.stringify(event, null, 2) + '\n', {
          encoding: 'utf8',
          flag: 'wx',
        });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== 'EEXIST') throw err;
      }
      eventIds.push(eventId);
    }
  } catch {
    return NextResponse.json(
      { ok: false, error: 'Could not record acknowledgment' },
      { status: 500, headers: NO_STORE }
    );
  }

  return NextResponse.json(
    { ok: true, acknowledged: parsed.caseIds, eventIds },
    { headers: NO_STORE }
  );
}
