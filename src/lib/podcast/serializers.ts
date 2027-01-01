/**
 * Podcast Production Engine dashboard: the serializer boundary.
 *
 * THIS FILE IS THE ENFORCEMENT POINT for client-clean vs operator-verbose
 * (design Sections 2 D5, 9, 9.3). The client serializers WHITELIST fields;
 * they never spread a raw row, so any column added to the schema later is
 * private by default. The React client bundle only ever receives the output
 * of these functions, so verbose data never reaches a client browser at all.
 *
 * NEVER add to the client shapes: cost, attempt counts, error text, failed
 * step names, model names, research tools, depleted service names, queue
 * deadlines, resume stages, location or contact ids, or anything
 * credential-shaped. Those exist only in the operator serializers.
 */

import type {
  AudioProgress,
  ClientDeliverySummary,
  ClientDestination,
  ClientEvent,
  ClientJob,
  ClientQueueRow,
  GuestPermissionSummary,
  GuestSummary,
  OperatorDeliverySummary,
  OperatorDestination,
  OperatorEvent,
  OperatorGuestSummary,
  OperatorJob,
  OperatorQueueRow,
  PodcastGate,
  PodcastJobEventRow,
  PodcastJobReadContext,
  PodcastJobRow,
  PodcastProduct,
  PodcastSummary,
} from './types';

type JobWithContext = PodcastJobRow & Partial<PodcastJobReadContext>;

const MS_PER_DAY = 24 * 60 * 60 * 1000;

const UNKNOWN_DELIVERY: OperatorDeliverySummary = {
  status: 'unknown',
  guestsTotal: null,
  guestsReached: null,
  guestsUnreached: null,
  failedByChannel: null,
  reason: 'Delivery records were not read',
  guests: [],
  failed: [],
};

const UNKNOWN_DESTINATION: OperatorDestination = {
  status: 'unknown',
  clientLabel: null,
  showName: null,
  episodeTitle: null,
  coverAvailable: false,
  checkedAt: null,
  channelId: null,
  coverPath: null,
  reason: 'Destination was not checked',
};

/**
 * F50: client-safe delivery counts. Unknown is never zero; when the table is
 * missing or unreadable every count stays null.
 */
export function toClientDeliverySummary(
  delivery: OperatorDeliverySummary | null | undefined
): ClientDeliverySummary {
  const d = delivery ?? UNKNOWN_DELIVERY;
  const known = d.status === 'known';
  return {
    status: known ? 'known' : 'unknown',
    guestsTotal: known ? d.guestsTotal : null,
    guestsReached: known ? d.guestsReached : null,
    guestsUnreached: known ? d.guestsUnreached : null,
    failedByChannel: known ? d.failedByChannel : null,
    // Client copy stays a fixed plain phrase; the operator view carries detail.
    reason: known ? null : 'Delivery status is unknown',
  };
}

/** F50: operator delivery view with the per-guest drill-down. */
export function toOperatorDeliverySummary(
  delivery: OperatorDeliverySummary | null | undefined
): OperatorDeliverySummary {
  const d = delivery ?? UNKNOWN_DELIVERY;
  if (d.status !== 'known') {
    return {
      status: 'unknown',
      guestsTotal: null,
      guestsReached: null,
      guestsUnreached: null,
      failedByChannel: null,
      reason: d.reason,
      guests: [],
      failed: [],
    };
  }
  return {
    status: 'known',
    guestsTotal: d.guestsTotal,
    guestsReached: d.guestsReached,
    guestsUnreached: d.guestsUnreached,
    failedByChannel: d.failedByChannel,
    reason: d.reason,
    guests: d.guests,
    failed: d.failed,
  };
}

/** F50: client-safe destination; never exposes channel id or server path. */
export function toClientDestination(
  destination: OperatorDestination | null | undefined,
  coverImageUrl: string | null
): ClientDestination {
  const d = destination ?? UNKNOWN_DESTINATION;
  return {
    status: d.status,
    clientLabel: d.clientLabel,
    showName: d.showName,
    episodeTitle: d.episodeTitle,
    coverAvailable: Boolean(d.coverPath) || Boolean(coverImageUrl),
    checkedAt: d.checkedAt,
  };
}

/** F50: operator destination with channel id, cover path and read reason. */
export function toOperatorDestination(
  destination: OperatorDestination | null | undefined
): OperatorDestination {
  const d = destination ?? UNKNOWN_DESTINATION;
  return {
    status: d.status,
    clientLabel: d.clientLabel,
    showName: d.showName,
    episodeTitle: d.episodeTitle,
    coverAvailable: Boolean(d.coverPath),
    checkedAt: d.checkedAt,
    channelId: d.channelId,
    coverPath: d.coverPath,
    reason: d.reason,
  };
}

/* ------------------------------------------------------------------ */
/* F29: product, gate, guests and audio progress.                      */
/* ------------------------------------------------------------------ */

function toClientProduct(value: unknown): PodcastProduct {
  return value === 'duo' || value === 'roundtable' ? value : 'basic';
}

function toClientGate(value: unknown): PodcastGate {
  return value === 'waiting_voice' || value === 'waiting_review' || value === 'waiting_group'
    ? value
    : 'none';
}

function toClientAudioProgress(progress: AudioProgress | null | undefined): AudioProgress | null {
  if (!progress) return null;
  const state =
    progress.state === 'queued' || progress.state === 'generating' ? progress.state : 'unknown';
  return {
    state,
    turnsDone: typeof progress.turnsDone === 'number' ? progress.turnsDone : null,
    turnsTotal: typeof progress.turnsTotal === 'number' ? progress.turnsTotal : null,
    lastProgress: typeof progress.lastProgress === 'string' ? progress.lastProgress : null,
  };
}

const SAMPLE_STATE_VALUES: string[] = ['none', 'uploaded', 'ready', 'failed', 'expired', 'deleted'];
const ANSWERS_STATE_VALUES: string[] = ['none', 'saved', 'finished'];

/**
 * F29: client-safe guest whitelist. Never carries the contact id or the
 * permission line; those exist only in the operator serializer.
 */
export function toClientGuests(
  guests: Array<OperatorGuestSummary | GuestSummary> | null | undefined
): GuestSummary[] {
  if (!Array.isArray(guests)) return [];
  const out: GuestSummary[] = [];
  for (const g of guests) {
    if (!g || typeof g !== 'object' || typeof g.speakerIndex !== 'number') continue;
    out.push({
      speakerIndex: g.speakerIndex,
      displayName: typeof g.displayName === 'string' ? g.displayName : null,
      included: Boolean(g.included),
      answersState: ANSWERS_STATE_VALUES.includes(g.answersState) ? g.answersState : 'none',
      sampleState: SAMPLE_STATE_VALUES.includes(g.sampleState) ? g.sampleState : 'none',
    });
  }
  return out;
}

const UNKNOWN_GUEST_PERMISSION: GuestPermissionSummary = {
  status: 'unknown',
  used: null,
  reserved: null,
  available: null,
  maxEpisodes: null,
  permissionState: null,
  line: 'Permission status unknown',
};

/** F29: operator guests with the contact id and each guest's permission line. */
export function toOperatorGuests(
  guests: Array<OperatorGuestSummary | GuestSummary> | null | undefined
): OperatorGuestSummary[] {
  if (!Array.isArray(guests)) return [];
  const out: OperatorGuestSummary[] = [];
  for (const g of guests) {
    if (!g || typeof g !== 'object' || typeof g.speakerIndex !== 'number') continue;
    const op = g as OperatorGuestSummary;
    out.push({
      speakerIndex: g.speakerIndex,
      displayName: typeof g.displayName === 'string' ? g.displayName : null,
      included: Boolean(g.included),
      answersState: ANSWERS_STATE_VALUES.includes(g.answersState) ? g.answersState : 'none',
      sampleState: SAMPLE_STATE_VALUES.includes(g.sampleState) ? g.sampleState : 'none',
      contactId: typeof op.contactId === 'string' ? op.contactId : null,
      permission: op.permission ?? UNKNOWN_GUEST_PERMISSION,
    });
  }
  return out;
}

/** Whole days since an ISO timestamp (UTC), floored at 0. */
export function daysSince(iso: string | null): number | null {
  if (!iso) return null;
  const then = Date.parse(/Z|[+-]\d{2}:\d{2}$/.test(iso) ? iso : iso + 'Z');
  if (Number.isNaN(then)) return null;
  return Math.max(0, Math.floor((Date.now() - then) / MS_PER_DAY));
}

/** Client-clean job: strict whitelist (design Section 9 matrix). */
export function toClientJob(row: JobWithContext): ClientJob {
  return {
    jobId: row.job_id,
    submitterFirstName: row.submitter_first_name,
    submitterLastName: row.submitter_last_name,
    submitterEmail: row.submitter_email,
    submitterPhone: row.submitter_phone,
    episodeTitle: row.episode_title,
    episodeDescription: row.episode_description,
    episodeNumber: row.episode_number,
    mode: row.mode,
    style: row.style,
    showName: row.show_name,
    hostName: row.host_name,
    status: row.status,
    queueState: row.queue_state,
    heldDays: row.queue_state === 'held' ? daysSince(row.queued_at) : null,
    links: {
      podbeanPermalink: row.podbean_permalink,
      episodePackageUrl: row.episode_package_url,
      speechScriptUrl: row.speech_script_url,
      bookTeaserUrl: row.book_teaser_url,
      mp3MediaUrl: row.mp3_media_url,
      coverImageUrl: row.cover_image_url,
    },
    spokenWordCount: row.spoken_word_count,
    runtimeMinutes: row.runtime_minutes,
    publishTimestamp: row.publish_timestamp,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    completedAt: row.completed_at,
    agedOutAt: row.aged_out_at,
    piiScrubbed: row.pii_scrubbed_at !== null,
    product: toClientProduct(row.product),
    gate: toClientGate(row.gate),
    guests: toClientGuests(row.guests),
    audioProgress: toClientAudioProgress(row.audioProgress),
    delivery: toClientDeliverySummary(row.delivery),
    destination: toClientDestination(row.destination, row.cover_image_url),
  };
}

/** Operator-verbose job: the client shape plus internals. */
export function toOperatorJob(row: JobWithContext): OperatorJob {
  return {
    ...toClientJob(row),
    guests: toOperatorGuests(row.guests),
    storage: row.storage ?? null,
    delivery: toOperatorDeliverySummary(row.delivery),
    destination: toOperatorDestination(row.destination),
    recovery: row.recovery ?? null,
    clientId: row.client_id,
    locationId: row.location_id,
    contactId: row.contact_id,
    attemptCount: row.attempt_count,
    failedStep: row.failed_step,
    lastError: row.last_error,
    costAccruedUsd: row.cost_accrued_usd,
    writingModel: row.writing_model,
    researchTool: row.research_tool,
    queuedService: row.queued_service,
    queuedAt: row.queued_at,
    queueDeadline: row.queue_deadline,
    resumeStage: row.resume_stage,
  };
}

/**
 * Client-clean events: stage transitions only. Events with no status change
 * (pure notes, cost markers) are dropped entirely for clients.
 */
export function toClientEvents(rows: PodcastJobEventRow[]): ClientEvent[] {
  return rows
    .filter((e) => e.to_status !== null && e.to_status !== e.from_status)
    .map((e) => ({
      eventId: e.event_id,
      at: e.at,
      fromStatus: e.from_status,
      toStatus: e.to_status,
    }));
}

/** Operator events: everything, including notes and cost deltas. */
export function toOperatorEvents(rows: PodcastJobEventRow[]): OperatorEvent[] {
  return rows.map((e) => ({
    eventId: e.event_id,
    at: e.at,
    fromStatus: e.from_status,
    toStatus: e.to_status,
    note: e.note,
    costDeltaUsd: e.cost_delta_usd,
  }));
}

/** Client queue row: age and identity, never the service name. */
export function toClientQueueRow(row: PodcastJobRow): ClientQueueRow {
  return {
    jobId: row.job_id,
    submitterFirstName: row.submitter_first_name,
    submitterLastName: row.submitter_last_name,
    episodeTitle: row.episode_title,
    mode: row.mode,
    style: row.style,
    queueState: row.queue_state,
    heldDays: row.queue_state === 'held' ? daysSince(row.queued_at) : null,
    agedOutAt: row.aged_out_at,
    createdAt: row.created_at,
  };
}

/** Operator queue row: adds service, deadline, resume stage, payload flag. */
export function toOperatorQueueRow(row: PodcastJobRow, payloadPresent: boolean): OperatorQueueRow {
  return {
    ...toClientQueueRow(row),
    queuedService: row.queued_service,
    queuedAt: row.queued_at,
    queueDeadline: row.queue_deadline,
    resumeStage: row.resume_stage,
    payloadPresent,
  };
}

/** Summary counts; spendThisMonth is attached only for operator sessions. */
export function toSummary(counts: {
  inProduction: number;
  published: number;
  publishedThisMonth: number;
  held: number;
  failed: number;
  spendThisMonth: number;
}, operator: boolean): PodcastSummary {
  const base: PodcastSummary = {
    inProduction: counts.inProduction,
    published: counts.published,
    publishedThisMonth: counts.publishedThisMonth,
    held: counts.held,
    failed: counts.failed,
  };
  if (operator) base.spendThisMonth = counts.spendThisMonth;
  return base;
}

/**
 * The operator-only key set, exported so tests can assert the client
 * serializer never emits any of them (acceptance criterion 6).
 */
export const OPERATOR_ONLY_JOB_KEYS = [
  'clientId',
  'locationId',
  'contactId',
  'attemptCount',
  'failedStep',
  'lastError',
  'costAccruedUsd',
  'writingModel',
  'researchTool',
  'queuedService',
  'queuedAt',
  'queueDeadline',
  'resumeStage',
  'recovery',
  'storage',
] as const;
