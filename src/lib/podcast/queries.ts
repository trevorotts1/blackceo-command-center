/**
 * Podcast Production Engine dashboard: read queries.
 *
 * Every query is parameterized by the box's own client_id (design 10.1.2)
 * and runs on the read-only handle. No query here can mutate anything: the
 * connection is opened { readonly: true } and better-sqlite3 throws on any
 * write attempt at the SQLite layer.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import type Database from 'better-sqlite3';
import type {
  DeliveryChannel,
  DeliveryChannelOutcome,
  DeliveryFailure,
  DeliveryState,
  GuestDeliveryStatus,
  OperatorDeliverySummary,
  OperatorDestination,
  PodcastCaseRow,
  PodcastDeliveryRow,
  PodcastJobEventRow,
  PodcastJobReadRow,
  PodcastJobRow,
  PodcastStatus,
  RecoveryAction,
  RecoveryActionRecord,
  RecoverySnapshot,
} from './types';
import { STAGE_META } from './stages';

export interface JobListFilters {
  status?: string | null;
  mode?: string | null;
  style?: string | null;
  q?: string | null;
  cursor?: string | null;
  limit?: number;
  since?: string | null;
}

const MAX_LIMIT = 100;

export function listJobs(
  db: Database.Database,
  clientId: string,
  filters: JobListFilters
): { rows: PodcastJobReadRow[]; nextCursor: string | null } {
  const clauses: string[] = ['client_id = @clientId'];
  const params: Record<string, unknown> = { clientId };

  if (filters.status) {
    clauses.push('status = @status');
    params.status = filters.status;
  }
  if (filters.mode) {
    clauses.push('mode = @mode');
    params.mode = filters.mode;
  }
  if (filters.style) {
    clauses.push('style = @style');
    params.style = filters.style;
  }
  if (filters.q) {
    clauses.push(
      "(COALESCE(episode_title,'') LIKE @q OR COALESCE(submitter_first_name,'') LIKE @q " +
        "OR COALESCE(submitter_last_name,'') LIKE @q)"
    );
    params.q = `%${filters.q}%`;
  }
  if (filters.since) {
    clauses.push('updated_at > @since');
    params.since = filters.since;
  }
  if (filters.cursor) {
    // job_id is a ULID: lexically sortable by creation time. Cursor pages
    // walk newest-first, so the next page is strictly smaller ids.
    clauses.push('job_id < @cursor');
    params.cursor = filters.cursor;
  }

  const limit = Math.min(Math.max(filters.limit ?? 25, 1), MAX_LIMIT);
  const rows = db
    .prepare(
      `SELECT * FROM podcast_jobs WHERE ${clauses.join(' AND ')} ` +
        'ORDER BY job_id DESC LIMIT @limit'
    )
    .all({ ...params, limit: limit + 1 }) as PodcastJobRow[];

  let nextCursor: string | null = null;
  if (rows.length > limit) {
    rows.length = limit;
    nextCursor = rows[rows.length - 1]?.job_id ?? null;
  }
  return { rows: rows.map((row) => withListContext(db, row)), nextCursor };
}

export function getJob(db: Database.Database, clientId: string, jobId: string): PodcastJobReadRow | null {
  const row = db
    .prepare('SELECT * FROM podcast_jobs WHERE client_id = ? AND job_id = ?')
    .get(clientId, jobId) as PodcastJobRow | undefined;
  return row ? withDetailContext(db, row) : null;
}

export function getJobEvents(db: Database.Database, jobId: string): PodcastJobEventRow[] {
  return db
    .prepare('SELECT * FROM podcast_job_events WHERE job_id = ? ORDER BY at ASC, event_id ASC')
    .all(jobId) as PodcastJobEventRow[];
}

export function hasPayload(db: Database.Database, jobId: string): boolean {
  const row = db
    .prepare('SELECT 1 AS present FROM podcast_job_payloads WHERE job_id = ?')
    .get(jobId) as { present: number } | undefined;
  return row !== undefined;
}

export function listHeld(db: Database.Database, clientId: string): PodcastJobRow[] {
  return db
    .prepare(
      "SELECT * FROM podcast_jobs WHERE client_id = ? AND queue_state = 'held' " +
        'ORDER BY queued_at ASC'
    )
    .all(clientId) as PodcastJobRow[];
}

/** Aged-out rows from the last 90 days (design Section 8.2 item 2). */
export function listAgedOut(db: Database.Database, clientId: string): PodcastJobRow[] {
  return db
    .prepare(
      "SELECT * FROM podcast_jobs WHERE client_id = ? AND queue_state = 'aged_out' " +
        "AND aged_out_at >= datetime('now', '-90 days') ORDER BY aged_out_at DESC"
    )
    .all(clientId) as PodcastJobRow[];
}

export function summaryCounts(db: Database.Database, clientId: string): {
  inProduction: number;
  published: number;
  publishedThisMonth: number;
  held: number;
  failed: number;
  spendThisMonth: number;
} {
  const one = (sql: string): number => {
    const row = db.prepare(sql).get(clientId) as { n: number } | undefined;
    return row?.n ?? 0;
  };
  const inProduction = one(
    "SELECT COUNT(*) AS n FROM podcast_jobs WHERE client_id = ? AND status NOT IN ('complete','failed','queued_credit_out')"
  );
  const published = one(
    "SELECT COUNT(*) AS n FROM podcast_jobs WHERE client_id = ? AND status = 'complete'"
  );
  const publishedThisMonth = one(
    "SELECT COUNT(*) AS n FROM podcast_jobs WHERE client_id = ? AND status = 'complete' " +
      "AND completed_at >= datetime('now', 'start of month')"
  );
  const held = one(
    "SELECT COUNT(*) AS n FROM podcast_jobs WHERE client_id = ? AND queue_state = 'held'"
  );
  const failed = one(
    "SELECT COUNT(*) AS n FROM podcast_jobs WHERE client_id = ? AND status = 'failed'"
  );
  const spendRow = db
    .prepare(
      'SELECT COALESCE(SUM(cost_accrued_usd), 0) AS n FROM podcast_jobs WHERE client_id = ? ' +
        "AND updated_at >= datetime('now', 'start of month')"
    )
    .get(clientId) as { n: number } | undefined;
  return {
    inProduction,
    published,
    publishedThisMonth,
    held,
    failed,
    spendThisMonth: Math.round((spendRow?.n ?? 0) * 100) / 100,
  };
}

/* ------------------------------------------------------------------ */
/* F50: delivery rows, destination.json and recovery, all read only.   */
/* Missing table or file returns unknown, never zero.                  */
/* ------------------------------------------------------------------ */

const JOB_ID_PATTERN = /^pj_[A-Za-z0-9_-]+$/;

function unknownDeliverySummary(reason: string): OperatorDeliverySummary {
  return {
    status: 'unknown',
    guestsTotal: null,
    guestsReached: null,
    guestsUnreached: null,
    failedByChannel: null,
    reason,
    guests: [],
    failed: [],
  };
}

function deliveryReason(channel: DeliveryChannel, state: DeliveryState): string {
  if (state === 'failed') return channel === 'email' ? 'email bounced' : 'sms failed';
  if (state === 'unconfirmed') return 'delivery unconfirmed';
  return 'not confirmed yet';
}

/**
 * Read the delivery rows for one job from podcast_deliveries. Returns null
 * when the table is missing or unreadable so callers can report unknown.
 */
export function listJobDeliveries(
  db: Database.Database,
  jobId: string
): PodcastDeliveryRow[] | null {
  try {
    return db
      .prepare('SELECT * FROM podcast_deliveries WHERE job_id = ? ORDER BY at ASC, delivery_id ASC')
      .all(jobId) as PodcastDeliveryRow[];
  } catch {
    return null;
  }
}

/**
 * Summarize delivery rows for one job. A guest counts as reached once at
 * least one allowed channel shows delivered (F44 rule). Counts on an empty
 * but readable table are a real zero; a missing table is handled by the caller.
 */
export function summarizeDeliveries(rows: PodcastDeliveryRow[]): OperatorDeliverySummary {
  const byGuest = new Map<string, DeliveryChannelOutcome[]>();
  const failed: DeliveryFailure[] = [];
  const failedByChannel: Partial<Record<DeliveryChannel, number>> = {};

  for (const row of rows) {
    if (!row || typeof row.contact_id !== 'string' || row.contact_id.length === 0) continue;
    const channel = row.channel;
    const state = row.state;
    if (channel !== 'email' && channel !== 'sms') continue;
    if (state !== 'sent' && state !== 'delivered' && state !== 'failed' && state !== 'unconfirmed') {
      continue;
    }
    const outcome: DeliveryChannelOutcome = {
      channel,
      state,
      at: typeof row.at === 'string' ? row.at : null,
      checkedAt: typeof row.checked_at === 'string' ? row.checked_at : null,
    };
    const list = byGuest.get(row.contact_id) ?? [];
    list.push(outcome);
    byGuest.set(row.contact_id, list);
    if (state === 'failed') {
      failedByChannel[channel] = (failedByChannel[channel] ?? 0) + 1;
      failed.push({
        contactId: row.contact_id,
        channel,
        state: 'failed',
        reason: deliveryReason(channel, state),
        at: outcome.at,
      });
    }
  }

  const guests: GuestDeliveryStatus[] = [];
  let guestsReached = 0;
  for (const [contactId, channels] of byGuest) {
    const reached = channels.some((c) => c.state === 'delivered');
    if (reached) guestsReached += 1;
    guests.push({ contactId, reached, channels });
  }

  return {
    status: 'known',
    guestsTotal: guests.length,
    guestsReached,
    guestsUnreached: guests.length - guestsReached,
    failedByChannel,
    reason: null,
    guests,
    failed,
  };
}

/** Per-job delivery summary; unknown (null counts) when the table is absent. */
export function getJobDeliverySummary(
  db: Database.Database,
  jobId: string
): OperatorDeliverySummary {
  const rows = listJobDeliveries(db, jobId);
  if (rows === null) {
    return unknownDeliverySummary('podcast_deliveries table is missing or unreadable');
  }
  return summarizeDeliveries(rows);
}

/** The job folder's state directory, per F41 publish_destination.py. */
function resolvePodcastStateDir(): string {
  const explicit = process.env.PODCAST_ENGINE_STATE_DIR;
  if (explicit && explicit.trim().length > 0) return explicit.trim();
  return path.join(os.homedir(), '.openclaw', 'podcast-engine', 'state');
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function unknownDestination(reason: string): OperatorDestination {
  return {
    status: 'unknown',
    clientLabel: null,
    showName: null,
    episodeTitle: null,
    coverAvailable: false,
    checkedAt: null,
    channelId: null,
    coverPath: null,
    reason,
  };
}

function destinationFromFile(raw: unknown): OperatorDestination {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return unknownDestination('Destination file unreadable');
  }
  const data = raw as Record<string, unknown>;
  const status =
    data.status === 'ok' || data.status === 'missing' || data.status === 'ambiguous'
      ? data.status
      : 'unknown';
  const coverPath = stringOrNull(data.cover_path);
  let reason: string | null = null;
  if (status === 'missing') reason = 'No channel was found for this show';
  else if (status === 'ambiguous') reason = 'Two different channel values were found for this show';
  else if (status === 'unknown') reason = 'Destination file unreadable';
  return {
    status,
    clientLabel: stringOrNull(data.client_label),
    showName: stringOrNull(data.show_name),
    episodeTitle: stringOrNull(data.episode_title),
    coverAvailable: Boolean(coverPath),
    checkedAt: stringOrNull(data.checked_at),
    channelId: stringOrNull(data.channel_id),
    coverPath,
    reason,
  };
}

/**
 * Read destination.json from the job's folder, read only. Missing, unreadable
 * or malformed file returns status unknown, never ok and never zero.
 */
export function readJobDestination(jobId: string): OperatorDestination {
  if (!JOB_ID_PATTERN.test(jobId)) return unknownDestination('Invalid episode id for destination lookup');
  const filePath = path.join(resolvePodcastStateDir(), 'jobs', jobId, 'destination.json');
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return destinationFromFile(raw);
  } catch {
    return unknownDestination('Destination file missing or unreadable');
  }
}

function isRecoveryAction(value: string | null): value is RecoveryAction {
  return value === 'resume_upload' || value === 'refresh_link' || value === 'resend_delivery';
}

function safeRecoveryAction(caseRow: PodcastCaseRow | null, row: PodcastJobRow): RecoveryAction | null {
  if (caseRow?.state === 'resolved') return null;
  const handoff = typeof caseRow?.handoff === 'number' ? caseRow.handoff : null;
  if (handoff === 6) return 'resume_upload';
  if (handoff === 7 || handoff === 8) return 'refresh_link';
  if (handoff === 9) return 'resend_delivery';
  const kind = caseRow?.kind ?? '';
  if (isRecoveryAction(kind)) return kind;
  const hint = `${kind} ${row.failed_step ?? ''} ${row.last_error ?? ''}`.toLowerCase();
  if (hint.includes('upload') || hint.includes('audio') || hint.includes('voice') || hint.includes('sample')) {
    return 'resume_upload';
  }
  if (hint.includes('link') || hint.includes('publish') || hint.includes('podbean') || hint.includes('permalink')) {
    return 'refresh_link';
  }
  if (hint.includes('deliver') || hint.includes('resend') || hint.includes('bounce') || hint.includes('sms') || hint.includes('email')) {
    return 'resend_delivery';
  }
  return null;
}

function getLastSuccessfulEvent(
  db: Database.Database,
  jobId: string
): { label: string | null; at: string | null } | null {
  try {
    const rows = db
      .prepare('SELECT * FROM podcast_job_events WHERE job_id = ? ORDER BY at DESC, event_id DESC')
      .all(jobId) as PodcastJobEventRow[];
    for (const event of rows) {
      const status = event.to_status;
      if (!status || status === 'failed' || status === 'queued_credit_out') continue;
      const meta = STAGE_META[status as PodcastStatus];
      return { label: meta?.clientLabel ?? status, at: event.at ?? null };
    }
  } catch {
    // Missing events table leaves the field null (rendered as unknown).
  }
  return null;
}

function latestCase(db: Database.Database, jobId: string): PodcastCaseRow | null {
  try {
    const row = db
      .prepare(
        'SELECT * FROM podcast_cases WHERE job_id = ? ' +
          'ORDER BY opened_at DESC, case_id DESC LIMIT 1'
      )
      .get(jobId) as PodcastCaseRow | undefined;
    return row ?? null;
  } catch {
    // Missing cases table leaves the recovery panel with no case to act on.
    return null;
  }
}

/**
 * Recovery snapshot for the operator drawer: last successful event, failed
 * step, likely cause, next retry and one safe action. The engine schema has
 * no scheduled retry timestamp, so nextRetryAt stays null (unknown).
 */
export function getRecoverySnapshot(db: Database.Database, row: PodcastJobRow): RecoverySnapshot {
  const caseRow = latestCase(db, row.job_id);
  const lastAction: RecoveryActionRecord | null =
    caseRow &&
    (caseRow.last_action || caseRow.last_action_at || caseRow.last_action_by || caseRow.outcome)
      ? {
          action: stringOrNull(caseRow.last_action),
          by: stringOrNull(caseRow.last_action_by),
          at: stringOrNull(caseRow.last_action_at),
          result: stringOrNull(caseRow.outcome),
        }
      : null;
  return {
    caseId: stringOrNull(caseRow?.case_id),
    action: safeRecoveryAction(caseRow, row),
    lastSuccessfulEvent: getLastSuccessfulEvent(db, row.job_id),
    failedStep: row.failed_step,
    likelyCause: row.last_error,
    nextRetryAt: null,
    lastAction,
  };
}

function withListContext(db: Database.Database, row: PodcastJobRow): PodcastJobReadRow {
  return {
    ...row,
    delivery: getJobDeliverySummary(db, row.job_id),
    destination: readJobDestination(row.job_id),
  };
}

function withDetailContext(db: Database.Database, row: PodcastJobRow): PodcastJobReadRow {
  return {
    ...withListContext(db, row),
    recovery: getRecoverySnapshot(db, row),
  };
}
