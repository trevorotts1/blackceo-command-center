import fs from 'fs';
import path from 'path';
import { NextRequest, NextResponse } from 'next/server';
import type Database from 'better-sqlite3';
import {
  getLastUpdatedAt,
  getPodcastReadDb,
  resolvePodcastClientId,
  resolvePodcastDbPath,
} from '@/lib/podcast/db';
import { viewerFromRequest } from '@/lib/podcast/auth';
import {
  countVisibleCaseRows,
  listCases,
  toClientCase,
  toOperatorCase,
  visibleCases,
} from '@/lib/podcast/cases';
import { decorateJobRows } from '@/lib/podcast/queries';
import { toClientJob, toOperatorJob } from '@/lib/podcast/serializers';
import type { ClientJob, OperatorJob, PodcastJobRow, PodcastStatus } from '@/lib/podcast/types';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'Cache-Control': 'no-store' };
const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const MAX_QUERY_LENGTH = 200;
const GUEST_MATCH_LIMIT = 50;

const ALL_STATUSES: PodcastStatus[] = [
  'received',
  'researching',
  'writing',
  'in_qc',
  'generating_art',
  'producing_audio',
  'publishing',
  'enrolling',
  'complete',
  'failed',
  'queued_credit_out',
];

const TABLE_SPEAKERS = 'podcast_speakers';
const TABLE_JOURNEY = 'podcast_journey';

interface GuestMatchRow {
  job_id: string;
  speaker_index: number;
  display_name: string | null;
  show_name: string | null;
  episode_title: string | null;
  contact_id: string | null;
}

interface SearchGuestMatch {
  jobId: string;
  speakerIndex: number;
  displayName: string;
  showName: string | null;
  episodeTitle: string | null;
  contactId?: string | null;
}

interface SearchCounts {
  total: number;
  matching: number;
  byStatus: Record<string, number>;
  needsAttention: number | null;
  waitingOnGuests: number | null;
  inProduction: number;
  live: number;
  deliveryOutstanding: number | null;
}

function filterParam(value: string | null): string | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed === 'all') return null;
  return trimmed;
}

function tableExists(db: Database.Database, name: string): boolean {
  try {
    const row = db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) as { present: number } | undefined;
    return row !== undefined;
  } catch {
    return false;
  }
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

/**
 * F49 step 10: board-sync.json sits beside the job database and carries the
 * `behind` flag written by board_sync.py (F48). The browser cannot read that
 * file, so the server reports the flag. Missing or unreadable means false.
 */
function readBoardSyncing(): boolean {
  try {
    const file = path.join(path.dirname(resolvePodcastDbPath()), 'board-sync.json');
    if (!fs.existsSync(file)) return false;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { behind?: unknown };
    return parsed !== null && typeof parsed === 'object' && parsed.behind === true;
  } catch {
    return false;
  }
}

/**
 * GET /api/podcast/search?q=&status=&mode=&style=&cursor=&limit=25
 *
 * F49 server-side search and counts. Search and counts run in SQL over every
 * record the box's viewer may see, never over only the loaded page. The
 * viewer boundary matches the other routes: a client token sees only this
 * box's client_id rows, through the client serializer whitelist with no
 * costs or internal fields; an operator gets the operator serializer.
 *
 * When the Roundtable tables exist (F22 fixed names), guest names from
 * podcast_speakers are searchable and returned by name. The Needs attention,
 * Waiting on guests and Delivery outstanding counts come from the same cases
 * list the page shows (cases.ts), so each tile count equals the list it opens;
 * a missing cases table or journey table leaves its counts null (unknown),
 * never 0. F07 outage rule: a missing DB, missing client id or read failure
 * returns dataAvailable false with empty lists and null counts, never zeros.
 */
export function GET(req: NextRequest): NextResponse {
  const viewer = viewerFromRequest(req);
  if (viewer.kind === 'none') {
    return NextResponse.json(
      { error: 'Access unavailable', dataAvailable: false },
      { status: 401, headers: NO_STORE }
    );
  }
  const operator = viewer.kind === 'operator';

  const unavailable = (): NextResponse =>
    NextResponse.json(
      {
        dataAvailable: false,
        jobs: [],
        guests: [],
        guestsAvailable: false,
        nextCursor: null,
        lastUpdatedAt: null,
        counts: null,
        boardSyncing: false,
      },
      { headers: NO_STORE }
    );

  const db = getPodcastReadDb();
  const clientId = db ? resolvePodcastClientId(db) : null;
  if (!db || !clientId) return unavailable();

  try {
    const sp = req.nextUrl.searchParams;
    const queryRaw = (sp.get('q') ?? '').trim().slice(0, MAX_QUERY_LENGTH);
    const query = queryRaw.length > 0 ? queryRaw : null;
    const statusFilter = filterParam(sp.get('status'));
    const modeFilter = filterParam(sp.get('mode'));
    const styleFilter = filterParam(sp.get('style'));
    const cursor = sp.get('cursor');
    const limitRaw = Number(sp.get('limit') ?? String(DEFAULT_LIMIT));
    const limit = Math.min(
      Math.max(Number.isFinite(limitRaw) ? Math.floor(limitRaw) : DEFAULT_LIMIT, 1),
      MAX_LIMIT
    );

    const hasSpeakers = tableExists(db, TABLE_SPEAKERS);
    const hasJourney = tableExists(db, TABLE_JOURNEY);

    const clauses: string[] = ['client_id = @clientId'];
    const params: Record<string, unknown> = { clientId };
    if (statusFilter) {
      clauses.push('status = @status');
      params.status = statusFilter;
    }
    if (modeFilter) {
      clauses.push('mode = @mode');
      params.mode = modeFilter;
    }
    if (styleFilter) {
      clauses.push('style = @style');
      params.style = styleFilter;
    }
    if (query) {
      params.q = `%${escapeLike(query)}%`;
      const textFields = [
        'episode_title',
        'show_name',
        'host_name',
        'submitter_first_name',
        'submitter_last_name',
        'episode_description',
      ];
      const likes = textFields.map((field) => `COALESCE(${field}, '') LIKE @q ESCAPE '\\'`);
      if (hasSpeakers) {
        likes.push(
          "EXISTS (SELECT 1 FROM podcast_speakers s WHERE s.job_id = podcast_jobs.job_id " +
            "AND s.role = 'guest' AND COALESCE(s.display_name, '') LIKE @q ESCAPE '\\')"
        );
      }
      clauses.push(`(${likes.join(' OR ')})`);
    }
    const whereSql = clauses.join(' AND ');

    const pageClauses = [...clauses];
    const pageParams: Record<string, unknown> = { ...params };
    if (cursor) {
      pageClauses.push('job_id < @cursor');
      pageParams.cursor = cursor;
    }
    pageParams.limit = limit + 1;

    const rows = db
      .prepare(
        `SELECT * FROM podcast_jobs WHERE ${pageClauses.join(' AND ')} ` +
          'ORDER BY job_id DESC LIMIT @limit'
      )
      .all(pageParams) as PodcastJobRow[];
    let nextCursor: string | null = null;
    if (rows.length > limit) {
      rows.length = limit;
      nextCursor = rows[rows.length - 1]?.job_id ?? null;
    }

    const matchingRow = db
      .prepare(`SELECT COUNT(*) AS n FROM podcast_jobs WHERE ${whereSql}`)
      .get(params) as { n: number } | undefined;
    const matching = matchingRow?.n ?? 0;

    const statusRows = db
      .prepare(
        `SELECT status AS status, COUNT(*) AS n FROM podcast_jobs WHERE ${whereSql} GROUP BY status`
      )
      .all(params) as Array<{ status: string; n: number }>;
    const byStatus: Record<string, number> = {};
    for (const s of ALL_STATUSES) byStatus[s] = 0;
    for (const r of statusRows) byStatus[r.status] = r.n;

    const totalsRow = db
      .prepare(
        'SELECT COUNT(*) AS total, ' +
          "COALESCE(SUM(CASE WHEN status = 'complete' THEN 1 ELSE 0 END), 0) AS live, " +
          "COALESCE(SUM(CASE WHEN status NOT IN ('complete','failed','queued_credit_out') THEN 1 ELSE 0 END), 0) AS inProduction " +
          'FROM podcast_jobs WHERE client_id = @clientId'
      )
      .get({ clientId }) as { total: number; live: number; inProduction: number } | undefined;

    // The three case-backed tile counts read the same visible cases and
    // grouping the Needs attention list renders, so every tile count equals
    // the list it opens. A missing cases table leaves them unknown
    // (available false), never 0.
    const casesRead = listCases(db, clientId);
    const viewerKind = operator ? 'operator' : 'client';
    const visible = visibleCases(casesRead.cases, viewerKind, clientId);
    const caseRows = visible.map((c) => (operator ? toOperatorCase(c) : toClientCase(c)));
    const caseCounts = casesRead.available ? countVisibleCaseRows(caseRows, viewerKind) : null;
    const needsAttention = caseCounts ? caseCounts.needsAttention : null;
    // A missing journey table leaves the guest-wait count unknown, never 0.
    const waitingOnGuests = caseCounts && hasJourney ? caseCounts.waitingOnGuests : null;
    const deliveryOutstanding = caseCounts ? caseCounts.deliveryOutstanding : null;

    let guests: SearchGuestMatch[] = [];
    if (query && hasSpeakers) {
      const guestRows = db
        .prepare(
          'SELECT s.job_id, s.speaker_index, s.display_name, j.show_name, j.episode_title, s.contact_id ' +
            'FROM podcast_speakers s JOIN podcast_jobs j ON j.job_id = s.job_id ' +
            "WHERE j.client_id = @clientId AND s.role = 'guest' " +
            "AND COALESCE(s.display_name, '') LIKE @q ESCAPE '\\' " +
            "ORDER BY COALESCE(s.display_name, '') COLLATE NOCASE ASC, s.job_id ASC, s.speaker_index ASC " +
            'LIMIT @limit'
        )
        .all({ clientId, q: `%${escapeLike(query)}%`, limit: GUEST_MATCH_LIMIT }) as GuestMatchRow[];
      guests = guestRows.map((g) => {
        if (operator) {
          return {
            jobId: g.job_id,
            speakerIndex: g.speaker_index,
            displayName: g.display_name ?? '',
            showName: g.show_name,
            episodeTitle: g.episode_title,
            contactId: g.contact_id,
          };
        }
        return {
          jobId: g.job_id,
          speakerIndex: g.speaker_index,
          displayName: g.display_name ?? '',
          showName: g.show_name,
          episodeTitle: g.episode_title,
        };
      });
    }

    const serialize = operator ? toOperatorJob : toClientJob;
    // Same shared decoration as the normal episode list: product, show,
    // delivery, guest and audio facts match what /api/podcast/jobs returns.
    const jobs: Array<ClientJob | OperatorJob> = decorateJobRows(db, rows).map(serialize);
    const counts: SearchCounts = {
      total: totalsRow?.total ?? 0,
      matching,
      byStatus,
      needsAttention,
      waitingOnGuests,
      inProduction: totalsRow?.inProduction ?? 0,
      live: totalsRow?.live ?? 0,
      deliveryOutstanding,
    };

    return NextResponse.json(
      {
        dataAvailable: true,
        jobs,
        guests,
        guestsAvailable: hasSpeakers,
        nextCursor,
        lastUpdatedAt: getLastUpdatedAt(db, clientId),
        counts,
        boardSyncing: readBoardSyncing(),
      },
      { headers: NO_STORE }
    );
  } catch {
    return unavailable();
  }
}
