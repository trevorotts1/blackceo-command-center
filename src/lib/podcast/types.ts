/**
 * Podcast Production Engine dashboard: shared types.
 *
 * The row shapes mirror the schema created and owned EXCLUSIVELY by the
 * engine's writer module (58-podcast-production-engine/scripts/podcast_state.py,
 * dashboard-design.md Section 5.1). The dashboard never creates or migrates
 * this schema; it only reads it (plus the narrow token-auth write path in
 * Section 5.5 / 11 of the design).
 *
 * Serialized shapes come in two flavors, enforced at the API boundary
 * (design Section 9.3): ClientJob is a strict WHITELIST; OperatorJob extends
 * it with operator-only fields. New columns are private by default because
 * the client serializer never spreads raw rows.
 */

export type PodcastMode = 'personal_podcast_style' | 'interview_style_podcast';

export type PodcastStyle =
  | 'counter_intuitive'
  | 'vulnerable'
  | 'provocative'
  | 'passionate';

export type PodcastStatus =
  | 'received'
  | 'researching'
  | 'writing'
  | 'in_qc'
  | 'generating_art'
  | 'producing_audio'
  | 'publishing'
  | 'enrolling'
  | 'complete'
  | 'failed'
  | 'queued_credit_out';

export type QueueState = 'none' | 'held' | 'resumed' | 'aged_out';

/** Product values fixed by the wave 4 Duo schema (F22). */
export type PodcastProduct = 'basic' | 'duo' | 'roundtable';

/** Gate values fixed by the wave 4 Duo schema (F22). */
export type PodcastGate = 'none' | 'waiting_voice' | 'waiting_review' | 'waiting_group';

/** Raw podcast_jobs row exactly as stored by podcast_state.py. Server only. */
export interface PodcastJobRow {
  job_id: string;
  client_id: string;
  location_id: string;
  contact_id: string;
  submission_fingerprint: string;
  mode: PodcastMode;
  style: PodcastStyle;
  show_name: string | null;
  host_name: string | null;
  submitter_first_name: string | null;
  submitter_last_name: string | null;
  submitter_email: string | null;
  submitter_phone: string | null;
  status: PodcastStatus;
  resume_stage: string | null;
  attempt_count: number;
  failed_step: string | null;
  last_error: string | null;
  queue_state: QueueState;
  queued_at: string | null;
  queued_service: string | null;
  queue_deadline: string | null;
  aged_out_at: string | null;
  /** F29: added with the Duo schema (F22). Optional because an older database lacks these columns. */
  product?: PodcastProduct;
  gate?: PodcastGate;
  cost_accrued_usd: number;
  writing_model: string | null;
  research_tool: string | null;
  episode_title: string | null;
  episode_description: string | null;
  episode_number: number | null;
  podbean_permalink: string | null;
  episode_package_url: string | null;
  speech_script_url: string | null;
  book_teaser_url: string | null;
  mp3_media_url: string | null;
  cover_image_url: string | null;
  spoken_word_count: number | null;
  runtime_minutes: number | null;
  publish_timestamp: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  pii_scrubbed_at: string | null;
}

/** Raw podcast_job_events row. Server only. */
export interface PodcastJobEventRow {
  event_id: number;
  job_id: string;
  at: string;
  from_status: string | null;
  to_status: string | null;
  note: string | null;
  cost_delta_usd: number;
}

/** Raw podcast_dashboard_tokens row. Server only; token_hash never serialized. */
export interface PodcastDashboardTokenRow {
  token_id: string;
  client_id: string;
  token_hash: string;
  label: string | null;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  revoked_reason: string | null;
}

/** Raw podcast_client_state row. Server only. */
export interface PodcastClientStateRow {
  client_id: string;
  active: number;
  deactivated_at: string | null;
  note: string | null;
}

/* ------------------------------------------------------------------ */
/* F50: delivery, destination and recovery (read-only side data).      */
/* ------------------------------------------------------------------ */

export type DeliveryChannel = 'sms' | 'email';
export type DeliveryState = 'sent' | 'delivered' | 'failed' | 'unconfirmed';

/** Raw podcast_deliveries row from the engine (F43 journey.py). Server only. */
export interface PodcastDeliveryRow {
  delivery_id: string;
  job_id: string;
  contact_id: string;
  channel: DeliveryChannel;
  message_ref: string | null;
  state: DeliveryState;
  at: string;
  checked_at: string | null;
}

/** Client-safe delivery counts. Unknown is never zero. */
export interface ClientDeliverySummary {
  status: 'known' | 'unknown';
  guestsTotal: number | null;
  guestsReached: number | null;
  guestsUnreached: number | null;
  failedByChannel: Partial<Record<DeliveryChannel, number>> | null;
  reason: string | null;
}

/** One guest's outcome on one channel (operator view). */
export interface DeliveryChannelOutcome {
  channel: DeliveryChannel;
  state: DeliveryState;
  at: string | null;
  checkedAt: string | null;
}

/** One guest and each channel attempt (operator view). */
export interface GuestDeliveryStatus {
  contactId: string;
  reached: boolean;
  channels: DeliveryChannelOutcome[];
}

/** One failed delivery attempt with its plain reason (operator view). */
export interface DeliveryFailure {
  contactId: string;
  channel: DeliveryChannel;
  state: 'failed';
  reason: string;
  at: string | null;
}

/** Operator delivery view: client counts plus the guest drill-down. */
export interface OperatorDeliverySummary extends ClientDeliverySummary {
  guests: GuestDeliveryStatus[];
  failed: DeliveryFailure[];
}

export type DestinationStatus = 'ok' | 'missing' | 'ambiguous' | 'unknown';

/** Raw destination.json written by publish_destination.py (F41). Server only. */
export interface PodcastDestinationFile {
  status: 'ok' | 'missing' | 'ambiguous';
  channel_id: string | null;
  show_name: string | null;
  client_label: string | null;
  episode_title: string | null;
  cover_path: string | null;
  checked_at: string | null;
}

/** Client-safe destination: verified client name, show title and cover flag. */
export interface ClientDestination {
  status: DestinationStatus;
  clientLabel: string | null;
  showName: string | null;
  episodeTitle: string | null;
  coverAvailable: boolean;
  checkedAt: string | null;
}

/** Operator destination: adds channel, cover path and the read reason. */
export interface OperatorDestination extends ClientDestination {
  channelId: string | null;
  coverPath: string | null;
  reason: string | null;
}

export type RecoveryAction = 'resume_upload' | 'refresh_link' | 'resend_delivery';

export interface RecoveryActionRecord {
  action: string | null;
  by: string | null;
  at: string | null;
  result: string | null;
}

/** Operator recovery snapshot for the recovery panel. */
export interface RecoverySnapshot {
  caseId: string | null;
  action: RecoveryAction | null;
  lastSuccessfulEvent: { label: string | null; at: string | null } | null;
  failedStep: string | null;
  likelyCause: string | null;
  nextRetryAt: string | null;
  lastAction: RecoveryActionRecord | null;
}

/** Raw podcast_cases row from the engine (F43 journey.py). Server only. */
export interface PodcastCaseRow {
  case_id: string;
  journey_id: string | null;
  client_id: string | null;
  show_name: string | null;
  contact_id: string | null;
  job_id: string | null;
  handoff: number | null;
  kind: string | null;
  state: 'open' | 'acknowledged' | 'resolved';
  owner: string | null;
  opened_at: string | null;
  acknowledged_by: string | null;
  acknowledged_at: string | null;
  last_checked_at: string | null;
  last_action: string | null;
  last_action_by: string | null;
  last_action_at: string | null;
  outcome: string | null;
  resolved_at: string | null;
}

/* ------------------------------------------------------------------ */
/* F29: product, gate, guests, audio progress and storage (read only). */
/* ------------------------------------------------------------------ */

export type SpeakerRole = 'host' | 'guest';
export type SpeakerAnswersState = 'none' | 'saved' | 'finished';
export type SpeakerSampleState = 'none' | 'uploaded' | 'ready' | 'failed' | 'expired' | 'deleted';

/** Raw podcast_speakers row from the engine (F22). Server only. */
export interface PodcastSpeakerRow {
  speaker_id: string;
  job_id: string;
  contact_id: string | null;
  speaker_index: number;
  role: SpeakerRole;
  display_name: string | null;
  pronunciation_hint: string | null;
  sample_id: string | null;
  answers_state: SpeakerAnswersState;
  sample_state: SpeakerSampleState;
  included: number;
  created_at: string;
  updated_at: string;
}

/** Raw podcast_voice_permissions row from the engine (F22). Server only. */
export interface PodcastVoicePermissionRow {
  permission_id: string;
  client_id: string;
  show_name: string | null;
  contact_id: string;
  wording_version: string | null;
  granted_at: string | null;
  scope: string | null;
  max_episodes: number;
  state: 'active' | 'revoked' | 'used_up';
  revoked_at: string | null;
}

/** Raw podcast_permission_uses row from the engine (F22). Server only. */
export interface PodcastPermissionUseRow {
  use_id: string;
  permission_id: string;
  job_id: string | null;
  state: 'reserved' | 'used';
  at: string | null;
}

/** Client-safe guest on an episode: no contact id, no permission record. */
export interface GuestSummary {
  speakerIndex: number;
  displayName: string | null;
  included: boolean;
  answersState: SpeakerAnswersState;
  sampleState: SpeakerSampleState;
}

/** Operator permission line for one guest, worded like permission show (F22). */
export interface GuestPermissionSummary {
  status: 'known' | 'none' | 'unknown';
  used: number | null;
  reserved: number | null;
  available: number | null;
  maxEpisodes: number | null;
  permissionState: 'active' | 'revoked' | 'used_up' | null;
  line: string;
}

/** Operator guest view: adds the contact id and the permission line. */
export interface OperatorGuestSummary extends GuestSummary {
  contactId: string | null;
  permission: GuestPermissionSummary;
}

export type AudioProgressState = 'queued' | 'generating';

/** audio-progress.json in the job's folder, written by multi_voice_tts.py (F27). */
export interface AudioProgress {
  state: AudioProgressState | 'unknown';
  turnsDone: number | null;
  turnsTotal: number | null;
  lastProgress: string | null;
}

/** storage-status.json beside the job database, written by guest_sample_store.py status (F53). */
export interface PodcastStorageStatus {
  status: 'known' | 'unknown';
  cloudSpaceUsed: string | null;
  localTempSpace: string | null;
  oldestUploadWaiting: string | null;
  nextDeletion: string | null;
  overdueCleanup: string | null;
  reason: string | null;
}

/**
 * Server-only side data that queries.ts attaches to a job row before the
 * serializers shape it. Never serialized directly: the client serializer
 * whitelists the safe subset.
 */
export interface PodcastJobReadContext {
  delivery: OperatorDeliverySummary;
  destination: OperatorDestination;
  recovery: RecoverySnapshot | null;
  guests: OperatorGuestSummary[];
  audioProgress: AudioProgress | null;
  storage: PodcastStorageStatus | null;
}

/** A job row as returned by queries.ts: raw row plus read-only side data. */
export type PodcastJobReadRow = PodcastJobRow & Partial<PodcastJobReadContext>;

/* ------------------------------------------------------------------ */
/* Serialized shapes (design Section 9): client-clean vs operator.     */
/* ------------------------------------------------------------------ */

/** Output links panel; only non-null links render (design Section 8.1). */
export interface EpisodeLinks {
  podbeanPermalink: string | null;
  episodePackageUrl: string | null;
  speechScriptUrl: string | null;
  bookTeaserUrl: string | null;
  mp3MediaUrl: string | null;
  coverImageUrl: string | null;
}

/**
 * Client-clean job. STRICT WHITELIST. Never add cost, attempts, errors,
 * model names, service names, or any credential-shaped value here.
 * SPEC client_dashboard requires submitter identity to be visible.
 */
export interface ClientJob {
  jobId: string;
  submitterFirstName: string | null;
  submitterLastName: string | null;
  submitterEmail: string | null;
  submitterPhone: string | null;
  episodeTitle: string | null;
  episodeDescription: string | null;
  episodeNumber: number | null;
  mode: PodcastMode;
  style: PodcastStyle;
  showName: string | null;
  hostName: string | null;
  status: PodcastStatus;
  queueState: QueueState;
  heldDays: number | null;
  links: EpisodeLinks;
  spokenWordCount: number | null;
  runtimeMinutes: number | null;
  publishTimestamp: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
  agedOutAt: string | null;
  piiScrubbed: boolean;
  /** Which product the episode is (F29). Older databases fall back to basic. */
  product: PodcastProduct;
  /** Why the episode is waiting, or none (F29). */
  gate: PodcastGate;
  /** Guests on the episode (F29). Client-safe: no contact ids, no permission records. */
  guests: GuestSummary[];
  /** Voice work from audio-progress.json in the job's folder (F29). Null when absent. */
  audioProgress: AudioProgress | null;
  /** Published and delivered are shown apart (F50). Unknown is never zero. */
  delivery: ClientDeliverySummary;
  /** Where the episode is going before it publishes (F41 destination.json). */
  destination: ClientDestination;
}

/** Operator-verbose job: everything the client sees plus internals. */
export interface OperatorJob extends ClientJob {
  clientId: string;
  locationId: string;
  contactId: string;
  attemptCount: number;
  failedStep: string | null;
  lastError: string | null;
  costAccruedUsd: number;
  writingModel: string | null;
  researchTool: string | null;
  queuedService: string | null;
  queuedAt: string | null;
  queueDeadline: string | null;
  resumeStage: string | null;
  delivery: OperatorDeliverySummary;
  destination: OperatorDestination;
  recovery: RecoverySnapshot | null;
  /** F29: operator guest view with each guest's permission line. */
  guests: OperatorGuestSummary[];
  /** F29: storage line from storage-status.json (operator drawer only). */
  storage: PodcastStorageStatus | null;
}

/** Client-clean event: stage transitions only, no notes, no cost. */
export interface ClientEvent {
  eventId: number;
  at: string;
  fromStatus: string | null;
  toStatus: string | null;
}

/** Operator event: adds the sanitized note and the cost delta. */
export interface OperatorEvent extends ClientEvent {
  note: string | null;
  costDeltaUsd: number;
}

/** Queue rows (design Section 8.2). Client copy never names the service. */
export interface ClientQueueRow {
  jobId: string;
  submitterFirstName: string | null;
  submitterLastName: string | null;
  episodeTitle: string | null;
  mode: PodcastMode;
  style: PodcastStyle;
  queueState: QueueState;
  heldDays: number | null;
  agedOutAt: string | null;
  createdAt: string;
}

export interface OperatorQueueRow extends ClientQueueRow {
  queuedService: string | null;
  queuedAt: string | null;
  queueDeadline: string | null;
  resumeStage: string | null;
  payloadPresent: boolean;
}

/** Summary KPIs (design Section 13). Spend appears only for operators. */
export interface PodcastSummary {
  inProduction: number;
  published: number;
  publishedThisMonth: number;
  held: number;
  failed: number;
  spendThisMonth?: number;
}

/** Token listing shape for /podcast/ops/access. Hash never leaves the server. */
export interface TokenListItem {
  tokenId: string;
  label: string | null;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
  revokedReason: string | null;
}
