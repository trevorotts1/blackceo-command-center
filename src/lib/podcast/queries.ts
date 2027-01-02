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
import { resolvePodcastDbPath } from './db';
import type {
  AudioProgress,
  DeliveryChannel,
  DeliveryChannelOutcome,
  DeliveryFailure,
  DeliveryState,
  GuestDeliveryStatus,
  GuestPermissionSummary,
  OperatorDeliverySummary,
  OperatorDestination,
  OperatorGuestSummary,
  PodcastCaseRow,
  PodcastDeliveryRow,
  PodcastGate,
  PodcastJobEventRow,
  PodcastJobReadRow,
  PodcastJobRow,
  PodcastPermissionUseRow,
  PodcastProduct,
  PodcastSpeakerRow,
  PodcastStatus,
  PodcastStorageStatus,
  PodcastVoicePermissionRow,
  RecoveryAction,
  RecoveryActionRecord,
  RecoverySnapshot,
  SpeakerAnswersState,
  SpeakerSampleState,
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
  return { rows: decorateJobRows(db, rows), nextCursor };
}

/**
 * F49/F50 shared list decoration: product, gate and list context (delivery,
 * destination, guests, audio progress) for raw podcast_jobs rows. The normal
 * episode list and the server search both map through this one helper, so a
 * searched or filtered episode shows the same facts as the normal list.
 */
export function decorateJobRows(db: Database.Database, rows: PodcastJobRow[]): PodcastJobReadRow[] {
  const cols = jobColumnSet(db);
  return rows.map((row) => withListContext(db, withProductGate(row, cols)));
}

export function getJob(db: Database.Database, clientId: string, jobId: string): PodcastJobReadRow | null {
  const row = db
    .prepare('SELECT * FROM podcast_jobs WHERE client_id = ? AND job_id = ?')
    .get(clientId, jobId) as PodcastJobRow | undefined;
  return row ? withDetailContext(db, withProductGate(row, jobColumnSet(db))) : null;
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
 * least one allowed channel shows delivered (F44 rule). guestContacts seeds
 * every included guest, so a guest with no delivery row yet still counts in
 * guestsTotal (the engine's delivery_tracker.py guest set). Counts on an empty
 * but readable table are a real zero; a missing table is handled by the caller.
 */
export function summarizeDeliveries(
  rows: PodcastDeliveryRow[],
  guestContacts: string[] = []
): OperatorDeliverySummary {
  const byGuest = new Map<string, DeliveryChannelOutcome[]>();
  const failed: DeliveryFailure[] = [];
  const failedByChannel: Partial<Record<DeliveryChannel, number>> = {};

  for (const contactId of guestContacts) {
    if (typeof contactId === 'string' && contactId.length > 0 && !byGuest.has(contactId)) {
      byGuest.set(contactId, []);
    }
  }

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

/**
 * Included guest contacts for one job, matching delivery_tracker.py
 * _guest_contacts_for_job: the included guest speakers, else the job's own
 * contact_id when no included guest speaker exists.
 */
function includedGuestContacts(db: Database.Database, jobId: string): string[] {
  const guests: string[] = [];
  try {
    const speakers = db
      .prepare(
        "SELECT DISTINCT contact_id FROM podcast_speakers WHERE job_id = ? " +
          "AND lower(role) = 'guest' AND COALESCE(CAST(included AS INTEGER), 1) <> 0 " +
          'ORDER BY contact_id ASC'
      )
      .all(jobId) as Array<{ contact_id: string | null }>;
    for (const speaker of speakers) {
      if (typeof speaker.contact_id === 'string' && speaker.contact_id.length > 0) {
        guests.push(speaker.contact_id);
      }
    }
  } catch {
    // Older database without podcast_speakers: fall through to the job contact.
  }
  if (guests.length > 0) return guests;
  try {
    const job = db
      .prepare('SELECT contact_id FROM podcast_jobs WHERE job_id = ?')
      .get(jobId) as { contact_id?: string | null } | undefined;
    if (typeof job?.contact_id === 'string' && job.contact_id.length > 0) guests.push(job.contact_id);
  } catch {
    // Unreadable job row contributes no seed guest.
  }
  return guests;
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
  return summarizeDeliveries(rows, includedGuestContacts(db, jobId));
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
          // An open or acknowledged case outranks a newer resolved one.
          "ORDER BY CASE WHEN state = 'resolved' THEN 1 ELSE 0 END ASC, " +
          'opened_at DESC, case_id DESC LIMIT 1'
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

/* ------------------------------------------------------------------ */
/* F29: product, gate, guests, audio progress and storage, read only.  */
/* Missing columns or tables fall back to basic, none and empty lists. */
/* ------------------------------------------------------------------ */

const PODCAST_PRODUCTS: string[] = ['basic', 'duo', 'roundtable'];
const PODCAST_GATES: string[] = ['none', 'waiting_voice', 'waiting_review', 'waiting_group'];
const SAMPLE_STATES: string[] = ['none', 'uploaded', 'ready', 'failed', 'expired', 'deleted'];
const ANSWERS_STATES: string[] = ['none', 'saved', 'finished'];

interface JobColumnSet {
  product: boolean;
  gate: boolean;
}

/** F29: product and gate arrived with the Duo schema (F22). An older database lacks them. */
function jobColumnSet(db: Database.Database): JobColumnSet {
  try {
    const cols = db.prepare('PRAGMA table_info(podcast_jobs)').all() as Array<{ name?: unknown }>;
    const names = new Set(cols.map((c) => String(c?.name ?? '')));
    return { product: names.has('product'), gate: names.has('gate') };
  } catch {
    // Cannot introspect: normalise whatever the row carries.
    return { product: true, gate: true };
  }
}

function readProduct(value: unknown): PodcastProduct {
  return typeof value === 'string' && PODCAST_PRODUCTS.includes(value)
    ? (value as PodcastProduct)
    : 'basic';
}

function readGate(value: unknown): PodcastGate {
  return typeof value === 'string' && PODCAST_GATES.includes(value)
    ? (value as PodcastGate)
    : 'none';
}

/** Fill product and gate, falling back to basic and none on an older database. */
function withProductGate(row: PodcastJobRow, cols: JobColumnSet): PodcastJobRow {
  const raw = row as PodcastJobRow & { product?: unknown; gate?: unknown };
  return {
    ...row,
    product: cols.product ? readProduct(raw.product) : 'basic',
    gate: cols.gate ? readGate(raw.gate) : 'none',
  };
}

function readSampleState(value: unknown): SpeakerSampleState {
  return typeof value === 'string' && SAMPLE_STATES.includes(value)
    ? (value as SpeakerSampleState)
    : 'none';
}

function readAnswersState(value: unknown): SpeakerAnswersState {
  return typeof value === 'string' && ANSWERS_STATES.includes(value)
    ? (value as SpeakerAnswersState)
    : 'none';
}

/** Guests on one episode from podcast_speakers. A missing table gives an empty list. */
export function listJobSpeakers(db: Database.Database, jobId: string): PodcastSpeakerRow[] {
  try {
    return db
      .prepare(
        "SELECT * FROM podcast_speakers WHERE job_id = ? AND role = 'guest' " +
          'ORDER BY speaker_index ASC, speaker_id ASC'
      )
      .all(jobId) as PodcastSpeakerRow[];
  } catch {
    // Older database without the Duo tables has no guest speakers.
    return [];
  }
}

function noPermission(): GuestPermissionSummary {
  return {
    status: 'none',
    used: null,
    reserved: null,
    available: null,
    maxEpisodes: null,
    permissionState: null,
    line: 'No voice permission yet',
  };
}

function unknownPermission(): GuestPermissionSummary {
  return {
    status: 'unknown',
    used: null,
    reserved: null,
    available: null,
    maxEpisodes: null,
    permissionState: null,
    line: 'Permission status unknown',
  };
}

/**
 * F29: one guest's permission line for this show, worded like the engine's
 * permission show (F22): "3 of 7 used · 1 reserved · 3 available". Counts are
 * used and reserved rows on the permission; 7 comes from max_episodes.
 */
function permissionForGuest(
  db: Database.Database,
  job: PodcastJobRow,
  contactId: string | null
): GuestPermissionSummary {
  if (!contactId) return noPermission();
  try {
    const permission = db
      .prepare(
        'SELECT * FROM podcast_voice_permissions ' +
          "WHERE contact_id = ? AND client_id = ? AND COALESCE(show_name, '') = COALESCE(?, '') " +
          'ORDER BY granted_at DESC, permission_id DESC LIMIT 1'
      )
      .get(contactId, job.client_id, job.show_name) as PodcastVoicePermissionRow | undefined;
    if (!permission) return noPermission();
    const uses = db
      .prepare('SELECT * FROM podcast_permission_uses WHERE permission_id = ?')
      .all(permission.permission_id) as PodcastPermissionUseRow[];
    let used = 0;
    let reserved = 0;
    for (const use of uses) {
      if (use.state === 'used') used += 1;
      else if (use.state === 'reserved') reserved += 1;
    }
    const maxEpisodes =
      typeof permission.max_episodes === 'number' && permission.max_episodes > 0
        ? permission.max_episodes
        : null;
    if (maxEpisodes === null) return unknownPermission();
    const available = Math.max(0, maxEpisodes - used - reserved);
    const state =
      permission.state === 'revoked' || permission.state === 'used_up' ? permission.state : 'active';
    const line =
      state === 'revoked'
        ? 'Voice permission revoked'
        : `${used} of ${maxEpisodes} used · ${reserved} reserved · ${available} available`;
    return {
      status: 'known',
      used,
      reserved,
      available,
      maxEpisodes,
      permissionState: state,
      line,
    };
  } catch {
    // Missing Duo tables or unreadable permission rows leave the line unknown, never zero.
    return unknownPermission();
  }
}

/** F29: per-guest readiness and, for operators, each guest's permission line. */
export function getJobGuests(db: Database.Database, row: PodcastJobRow): OperatorGuestSummary[] {
  return listJobSpeakers(db, row.job_id)
    .filter((speaker) => speaker && typeof speaker.speaker_id === 'string')
    .map((speaker) => {
      const contactId = stringOrNull(speaker.contact_id);
      return {
        speakerIndex: typeof speaker.speaker_index === 'number' ? speaker.speaker_index : 0,
        displayName: stringOrNull(speaker.display_name),
        included: Number(speaker.included) === 1,
        answersState: readAnswersState(speaker.answers_state),
        sampleState: readSampleState(speaker.sample_state),
        contactId,
        permission: permissionForGuest(db, row, contactId),
      };
    });
}

function numberOrNull(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/**
 * Read audio-progress.json from the job's folder (F27: state, turns_done,
 * turns_total, last_progress). Missing or unreadable returns null so the
 * page shows no progress line instead of zero.
 */
export function readJobAudioProgress(jobId: string): AudioProgress | null {
  if (!JOB_ID_PATTERN.test(jobId)) return null;
  const filePath = path.join(resolvePodcastStateDir(), 'jobs', jobId, 'audio-progress.json');
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const data = raw as Record<string, unknown>;
    const state: AudioProgress['state'] =
      data.state === 'queued' || data.state === 'generating' ? data.state : 'unknown';
    return {
      state,
      turnsDone: numberOrNull(data.turns_done),
      turnsTotal: numberOrNull(data.turns_total),
      lastProgress: stringOrNull(data.last_progress),
    };
  } catch {
    return null;
  }
}

function unknownStorage(reason: string): PodcastStorageStatus {
  return {
    status: 'unknown',
    cloudSpaceUsed: null,
    localTempSpace: null,
    oldestUploadWaiting: null,
    nextDeletion: null,
    overdueCleanup: null,
    reason,
  };
}

function bytesCopy(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

function storageValue(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') return raw.trim().length > 0 ? raw.trim() : null;
  if (typeof raw === 'number') return Number.isFinite(raw) ? String(raw) : null;
  if (typeof raw === 'boolean') return raw ? 'yes' : 'no';
  if (Array.isArray(raw)) return String(raw.length);
  if (typeof raw === 'object') {
    const obj = raw as Record<string, unknown>;
    for (const key of ['text', 'value', 'bytes', 'count', 'at']) {
      if (key in obj) {
        const inner = storageValue(obj[key]);
        if (inner !== null) return inner;
      }
    }
  }
  return null;
}

function firstStorageKey(data: Record<string, unknown>, keys: string[]): unknown {
  for (const key of keys) {
    if (Object.prototype.hasOwnProperty.call(data, key)) return data[key];
  }
  return undefined;
}

function storageSpaceValue(raw: unknown): string | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return bytesCopy(raw);
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const bytes = (raw as Record<string, unknown>).bytes;
    if (typeof bytes === 'number' && Number.isFinite(bytes)) return bytesCopy(bytes);
  }
  return storageValue(raw);
}

/*
 * F53's status command writes storage-status.json beside the job database.
 * Its key names are not pinned in the spec, so accept the plain spellings
 * of the five fields it lists: cloud space used, local temp space, oldest
 * upload waiting, next deletion and any overdue clean-up.
 */
const STORAGE_CLOUD_KEYS = ['cloud_space_used', 'cloud_bytes_used', 'cloud_used_bytes', 'cloud_used', 'cloud_bytes', 'cloud_storage_used'];
const STORAGE_TEMP_KEYS = ['local_temp_space', 'local_temp_bytes', 'local_temp_used', 'local_temp_used_bytes', 'temp_space_used', 'temp_bytes'];
const STORAGE_OLDEST_KEYS = ['oldest_upload_waiting', 'oldest_upload_waiting_at', 'oldest_waiting_upload', 'oldest_waiting_upload_at', 'oldest_upload'];
const STORAGE_NEXT_DELETE_KEYS = ['next_deletion', 'next_deletion_at', 'next_cleanup', 'next_cleanup_at'];
const STORAGE_OVERDUE_KEYS = ['overdue_cleanup', 'overdue_clean_up', 'overdue_cleanups', 'overdue_cleanup_count', 'overdue_clean_up_count'];

/**
 * Read storage-status.json beside the job database (F53). Missing or
 * unreadable file returns status unknown, never a zero.
 */
export function readStorageStatus(): PodcastStorageStatus {
  const filePath = path.join(path.dirname(resolvePodcastDbPath()), 'storage-status.json');
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return unknownStorage('Storage status file unreadable');
    }
    const data = raw as Record<string, unknown>;
    return {
      status: 'known',
      cloudSpaceUsed: storageSpaceValue(firstStorageKey(data, STORAGE_CLOUD_KEYS)),
      localTempSpace: storageSpaceValue(firstStorageKey(data, STORAGE_TEMP_KEYS)),
      oldestUploadWaiting: storageValue(firstStorageKey(data, STORAGE_OLDEST_KEYS)),
      nextDeletion: storageValue(firstStorageKey(data, STORAGE_NEXT_DELETE_KEYS)),
      overdueCleanup: storageValue(firstStorageKey(data, STORAGE_OVERDUE_KEYS)),
      reason: null,
    };
  } catch {
    return unknownStorage('Storage status file missing or unreadable');
  }
}

function withListContext(db: Database.Database, row: PodcastJobRow): PodcastJobReadRow {
  return {
    ...row,
    delivery: getJobDeliverySummary(db, row.job_id),
    destination: readJobDestination(row.job_id),
    guests: getJobGuests(db, row),
    audioProgress: readJobAudioProgress(row.job_id),
  };
}

function withDetailContext(db: Database.Database, row: PodcastJobRow): PodcastJobReadRow {
  return {
    ...withListContext(db, row),
    recovery: getRecoverySnapshot(db, row),
    storage: readStorageStatus(),
  };
}
