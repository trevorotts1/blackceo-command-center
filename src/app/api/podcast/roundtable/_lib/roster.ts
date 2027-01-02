/**
 * Roundtable roster reads (F55). Server only.
 *
 * Reads the engine tables the engine writer owns (podcast_state.py): the
 * group, the guest speakers, the interview invitations and the delivery
 * rows. Everything is read on the dashboard's read-only handle. Nothing here
 * writes a database row; group changes travel as events only.
 *
 * Missing tables and missing columns never break the screen. A missing
 * delivery table shows "Unknown", never zero. A missing group shows the
 * honest empty state.
 *
 * Start now preview comes from `group_record.py preview --job-id <id>` in
 * the installed Skill 58 tree, located the same way the repo locates the
 * Skill 58 capability manifest. When the script or its output is not
 * readable, the preview is reported unavailable and Start now stays off.
 */

import type Database from 'better-sqlite3';
import { execFile } from 'node:child_process';
import fs from 'fs';
import path from 'path';
import { findPodcastCapabilityManifestPath } from '@/lib/capability-manifest';
import { parseEngineTime } from '@/lib/podcast/format';
import type { PodcastJobRow } from '@/lib/podcast/types';
import type {
  RoundtableEventName,
  RoundtableGuestView,
  RoundtablePhase,
  RoundtablePreviewView,
  RoundtableRosterView,
  RoundtableStatusTone,
} from '@/components/podcast/RoundtableRoster';

const PREVIEW_TIMEOUT_MS = 5000;
const PREVIEW_MAX_BUFFER = 1024 * 1024;
// Card F55 step 4: Start now turns on when at least two guests are ready.
const ROUNDTABLE_MIN_GUESTS_FALLBACK = 2;

export interface RoundtableGroupRow {
  group_id: string;
  job_id: string;
  topic: string | null;
  main_question: string | null;
  host_contact_id: string | null;
  deadline_at: string | null;
  min_guests: number | null;
  max_guests: number | null;
  state: string | null;
  cast_frozen_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface RoundtableSpeakerRow {
  speaker_id: string;
  job_id: string;
  contact_id: string | null;
  speaker_index: number | null;
  role: string | null;
  display_name: string | null;
  sample_id: string | null;
  answers_state: string | null;
  sample_state: string | null;
  included: number | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface RoundtableInvitationRow {
  invitation_id: string;
  job_id: string;
  contact_id: string | null;
  show_name: string | null;
  product: string | null;
  purpose: string | null;
  state: string | null;
  question_set_version: string | null;
  reminder_count: number | null;
  last_sent_at: string | null;
  token_expires_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface RoundtableDeliveryRow {
  delivery_id: string;
  job_id: string;
  contact_id: string | null;
  channel: string | null;
  message_ref: string | null;
  state: string | null;
  at: string | null;
  checked_at: string | null;
}

interface GuestRow {
  contactId: string | null;
  displayName: string;
  speaker: RoundtableSpeakerRow | null;
  invitation: RoundtableInvitationRow | null;
  ready: boolean;
  needsHelpReason: string | null;
}

interface PreviewRun {
  preview: RoundtablePreviewView | null;
  error: string | null;
}

/* ------------------------------------------------------------------ */
/* Read-only table access                                              */
/* ------------------------------------------------------------------ */

function positiveInt(value: number | null | undefined, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const n = Math.floor(value);
  return n > 0 ? n : fallback;
}

export function readGroup(db: Database.Database, jobId: string): RoundtableGroupRow | null {
  try {
    const row = db
      .prepare(
        'SELECT * FROM podcast_groups WHERE job_id = ? ORDER BY created_at DESC, group_id DESC LIMIT 1'
      )
      .get(jobId) as RoundtableGroupRow | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

function readGuestSpeakers(db: Database.Database, jobId: string): RoundtableSpeakerRow[] {
  try {
    return db
      .prepare(
        "SELECT * FROM podcast_speakers WHERE job_id = ? AND role = 'guest' " +
          'ORDER BY speaker_index ASC, created_at ASC, speaker_id ASC'
      )
      .all(jobId) as RoundtableSpeakerRow[];
  } catch {
    return [];
  }
}

function readInterviewInvitations(db: Database.Database, jobId: string): RoundtableInvitationRow[] {
  try {
    return db
      .prepare(
        "SELECT * FROM podcast_invitations WHERE job_id = ? AND purpose = 'interview' " +
          'ORDER BY created_at DESC, invitation_id DESC'
      )
      .all(jobId) as RoundtableInvitationRow[];
  } catch {
    return [];
  }
}

/** Null means the delivery table is missing, which is "unknown", never zero. */
function readDeliveries(db: Database.Database, jobId: string): RoundtableDeliveryRow[] | null {
  try {
    return db
      .prepare('SELECT * FROM podcast_deliveries WHERE job_id = ? ORDER BY at DESC, delivery_id DESC')
      .all(jobId) as RoundtableDeliveryRow[];
  } catch {
    return null;
  }
}

/** Newest roundtable job for this box, or null. Falls back for older databases. */
export function resolveNewestRoundtableJob(db: Database.Database, clientId: string): PodcastJobRow | null {
  try {
    const row = db
      .prepare(
        "SELECT * FROM podcast_jobs WHERE client_id = ? AND product = 'roundtable' " +
          'ORDER BY created_at DESC, job_id DESC LIMIT 1'
      )
      .get(clientId) as PodcastJobRow | undefined;
    if (row) return row;
  } catch {
    // Older database without the product column: fall through to the groups join.
  }
  try {
    const row = db
      .prepare(
        'SELECT j.* FROM podcast_jobs j JOIN podcast_groups g ON g.job_id = j.job_id ' +
          'WHERE j.client_id = ? ORDER BY g.created_at DESC, j.created_at DESC, j.job_id DESC LIMIT 1'
      )
      .get(clientId) as PodcastJobRow | undefined;
    return row ?? null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* Guest rows                                                          */
/* ------------------------------------------------------------------ */

function missingReason(
  invitation: RoundtableInvitationRow | null,
  answersState: string | null,
  sampleState: string | null
): string | null {
  if (!invitation) return 'no invitation yet';
  if (invitation.state === null || invitation.state === 'created') return 'invitation not sent yet';
  if (invitation.state === 'expired') return 'invitation link expired';
  if (invitation.state === 'replaced') return 'invitation link replaced';
  if (answersState !== 'finished') {
    return answersState === 'saved' ? 'answers not finished' : 'answers not started';
  }
  if (sampleState !== 'ready') {
    if (sampleState === 'uploaded') return 'voice sample not checked yet';
    if (sampleState === 'failed') return 'voice sample failed, retry needed';
    if (sampleState === 'expired') return 'voice sample expired';
    if (sampleState === 'deleted') return 'voice sample deleted';
    return 'voice sample not recorded';
  }
  return null;
}

function makeGuestRow(
  speaker: RoundtableSpeakerRow | null,
  invitation: RoundtableInvitationRow | null
): GuestRow {
  const contactId = speaker?.contact_id ?? invitation?.contact_id ?? null;
  const displayName = (speaker?.display_name ?? '').trim() || 'Guest';
  const answersState = speaker?.answers_state ?? null;
  const sampleState = speaker?.sample_state ?? null;
  const ready = answersState === 'finished' && sampleState === 'ready';
  return {
    contactId,
    displayName,
    speaker,
    invitation,
    ready,
    needsHelpReason: ready ? null : missingReason(invitation, answersState, sampleState),
  };
}

function readGuestRows(db: Database.Database, jobId: string): GuestRow[] {
  const speakers = readGuestSpeakers(db, jobId);
  const invitations = readInterviewInvitations(db, jobId);
  const invitationByContact = new Map<string, RoundtableInvitationRow>();
  for (const inv of invitations) {
    if (inv.contact_id && !invitationByContact.has(inv.contact_id)) {
      invitationByContact.set(inv.contact_id, inv);
    }
  }
  const rows: GuestRow[] = [];
  const speakerContacts = new Set<string>();
  for (const speaker of speakers) {
    if (speaker.contact_id) speakerContacts.add(speaker.contact_id);
    const invitation = speaker.contact_id ? invitationByContact.get(speaker.contact_id) ?? null : null;
    rows.push(makeGuestRow(speaker, invitation));
  }
  // An invitation without a speaker row still gets a row so no guest is invisible.
  const extras = invitations
    .filter((inv) => inv.contact_id && !speakerContacts.has(inv.contact_id))
    .slice()
    .sort((a, b) => String(a.created_at ?? '').localeCompare(String(b.created_at ?? '')));
  const seen = new Set<string>();
  for (const invitation of extras) {
    const contact = invitation.contact_id as string;
    if (seen.has(contact)) continue;
    seen.add(contact);
    rows.push(makeGuestRow(null, invitation));
  }
  return rows;
}

/* ------------------------------------------------------------------ */
/* Labels                                                              */
/* ------------------------------------------------------------------ */

function invitationLabel(invitation: RoundtableInvitationRow | null): string {
  if (!invitation) return 'No invitation';
  switch (invitation.state) {
    case 'created':
      return 'Not sent yet';
    case 'sent':
      return 'Sent';
    case 'opened':
      return 'Opened';
    case 'finished':
      return 'Finished';
    case 'expired':
      return 'Expired';
    case 'replaced':
      return 'Replaced';
    default:
      return invitation.state ? invitation.state : 'Unknown';
  }
}

function answersLabel(state: string | null): string {
  switch (state) {
    case 'none':
      return 'None yet';
    case 'saved':
      return 'Saved, not finished';
    case 'finished':
      return 'Finished';
    default:
      return state ? state : 'Unknown';
  }
}

function sampleLabel(state: string | null): string {
  switch (state) {
    case 'none':
      return 'None yet';
    case 'uploaded':
      return 'Uploaded, not ready';
    case 'ready':
      return 'Sample ready';
    case 'failed':
      return 'Failed, retry needed';
    case 'expired':
      return 'Expired';
    case 'deleted':
      return 'Deleted';
    default:
      return state ? state : 'Unknown';
  }
}

function channelWord(channel: string | null): string {
  if (channel === 'sms') return 'text';
  if (channel === 'email') return 'email';
  return channel || 'message';
}

const DELIVERY_STATE_WORDS: Record<string, string> = {
  delivered: 'Delivered',
  sent: 'Sent',
  failed: 'Failed',
  unconfirmed: 'Unconfirmed',
};

/**
 * Final delivery for one guest. The delivery table comes from the journey
 * record (F43). Rows are newest first, so the first row per channel wins.
 * A missing table is "Unknown", never zero.
 */
function deliveryLabel(rows: RoundtableDeliveryRow[] | null, contactId: string | null): string {
  if (rows === null) return 'Unknown';
  if (!contactId) return 'Not sent yet';
  const byChannel = new Map<string, string>();
  for (const row of rows) {
    if (row.contact_id !== contactId) continue;
    const channel = row.channel || 'message';
    if (!byChannel.has(channel)) byChannel.set(channel, row.state || 'unconfirmed');
  }
  if (byChannel.size === 0) return 'Not sent yet';
  const parts: string[] = [];
  byChannel.forEach((state, channel) => {
    const word = DELIVERY_STATE_WORDS[state] ?? 'Unconfirmed';
    parts.push(`${word} (${channelWord(channel)})`);
  });
  return parts.join(', ');
}

function guestIncluded(guest: GuestRow): boolean {
  if (!guest.speaker) return false;
  return guest.speaker.included !== 0;
}

function guestStatus(
  phase: RoundtablePhase,
  jobStatus: string,
  ready: boolean,
  included: boolean
): { label: string; tone: RoundtableStatusTone } {
  if (phase === 'started') {
    if (!included) return { label: 'Not in this recording', tone: 'muted' };
    if (jobStatus === 'complete') return { label: 'Episode live', tone: 'ready' };
    if (jobStatus === 'failed') return { label: 'Needs attention', tone: 'alert' };
    if (jobStatus === 'queued_credit_out') return { label: 'On hold', tone: 'waiting' };
    return { label: 'Generating episode', tone: 'engine' };
  }
  if (phase === 'closed') return { label: 'Roundtable closed', tone: 'muted' };
  return ready
    ? { label: 'Guest finished', tone: 'ready' }
    : { label: 'Waiting on guest', tone: 'waiting' };
}

/* ------------------------------------------------------------------ */
/* group_record.py preview                                             */
/* ------------------------------------------------------------------ */

/**
 * The engine's roundtable launch minimum, from the installed Skill 58 tree's
 * config/voice-rules.json (roundtable_min_guests, the same value group_record.py
 * _required_ready_guests enforces). Falls back to the card's floor of two
 * guests when the installed config cannot be read.
 */
function engineMinGuests(): number {
  try {
    const manifest = findPodcastCapabilityManifestPath();
    if (manifest) {
      const rulesPath = path.join(path.dirname(path.dirname(manifest)), 'config', 'voice-rules.json');
      const raw: unknown = JSON.parse(fs.readFileSync(rulesPath, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const data = raw as Record<string, unknown>;
        const pe = data.podcast_engine;
        const peBlock = pe && typeof pe === 'object' && !Array.isArray(pe)
          ? (pe as Record<string, unknown>).voice_rules
          : null;
        const block =
          peBlock && typeof peBlock === 'object' && !Array.isArray(peBlock)
            ? (peBlock as Record<string, unknown>)
            : data.voice_rules && typeof data.voice_rules === 'object' && !Array.isArray(data.voice_rules)
              ? (data.voice_rules as Record<string, unknown>)
              : null;
        const value = block?.roundtable_min_guests;
        if (typeof value === 'number' && Number.isFinite(value) && value > 0) return Math.floor(value);
      }
    }
  } catch {
    // Fall through to the card's floor.
  }
  return ROUNDTABLE_MIN_GUESTS_FALLBACK;
}

/**
 * Ready guests required to start: the group's own min_guests or the engine's
 * launch minimum, whichever is higher (group_record.py _required_ready_guests).
 */
function requiredReadyGuests(rowMinGuests: number): number {
  return Math.max(rowMinGuests, engineMinGuests());
}

/**
 * The installed Skill 58 tree, located the same way capability-manifest.ts
 * locates it: the manifest lives at <skill root>/config/capability-manifest.json.
 */
function findGroupRecordScript(): string | null {
  try {
    const manifest = findPodcastCapabilityManifestPath();
    if (!manifest) return null;
    const script = path.join(path.dirname(path.dirname(manifest)), 'scripts', 'group_record.py');
    return fs.existsSync(script) && fs.statSync(script).isFile() ? script : null;
  } catch {
    return null;
  }
}

function runPreviewScript(script: string, jobId: string): Promise<{ ok: boolean; stdout: string }> {
  return new Promise((resolve) => {
    execFile(
      'python3',
      [script, 'preview', '--job-id', jobId],
      {
        timeout: PREVIEW_TIMEOUT_MS,
        maxBuffer: PREVIEW_MAX_BUFFER,
        encoding: 'utf8',
        env: process.env,
      },
      (err, stdout) => {
        if (err) {
          resolve({ ok: false, stdout: typeof stdout === 'string' ? stdout : '' });
          return;
        }
        resolve({ ok: true, stdout: typeof stdout === 'string' ? stdout : String(stdout) });
      }
    );
  });
}

function parseJsonOutput(stdout: string): unknown {
  const text = stdout.trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    // Fall through and scan lines upward for the machine-readable line.
  }
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      return JSON.parse(lines[i]);
    } catch {
      // Keep scanning.
    }
  }
  return null;
}

const INCLUDED_KEYS = ['included', 'included_guests', 'will_include', 'would_include', 'include', 'cast'];
const MISSED_KEYS = [
  'missed',
  'missed_guests',
  'will_miss',
  'would_miss',
  'excluded',
  'excluded_guests',
  'exclude',
  'not_included',
  'left_out',
  'missing',
];

function firstArray(record: Record<string, unknown>, keys: string[]): unknown[] | null {
  for (const key of keys) {
    const value = record[key];
    if (Array.isArray(value)) return value;
  }
  return null;
}

function guestNameFrom(item: unknown, byContact: Map<string, string>): string | null {
  if (typeof item === 'string') {
    const text = item.trim();
    if (!text) return null;
    return byContact.get(text) ?? text;
  }
  if (item && typeof item === 'object' && !Array.isArray(item)) {
    const record = item as Record<string, unknown>;
    for (const key of ['display_name', 'displayName', 'name', 'guest_name', 'guest']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
    for (const key of ['contact_id', 'contactId']) {
      const value = record[key];
      if (typeof value === 'string' && byContact.has(value)) return byContact.get(value) as string;
    }
  }
  return null;
}

function normalizePreview(parsed: unknown, guests: GuestRow[]): PreviewRun {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { preview: null, error: 'The engine preview returned no list of guests.' };
  }
  const record = parsed as Record<string, unknown>;
  const includedRaw = firstArray(record, INCLUDED_KEYS);
  const missedRaw = firstArray(record, MISSED_KEYS);
  if (!includedRaw && !missedRaw) {
    return { preview: null, error: 'The engine preview did not name who would be included.' };
  }
  const byContact = new Map<string, string>();
  for (const guest of guests) {
    if (guest.contactId) byContact.set(guest.contactId, guest.displayName);
  }
  const names = (items: unknown[] | null): string[] => {
    if (!items) return [];
    const out: string[] = [];
    for (const item of items) {
      const name = guestNameFrom(item, byContact);
      if (name && !out.includes(name)) out.push(name);
    }
    return out;
  };
  return { preview: { included: names(includedRaw), missed: names(missedRaw) }, error: null };
}

async function runPreview(jobId: string, guests: GuestRow[]): Promise<PreviewRun> {
  const script = findGroupRecordScript();
  if (!script) {
    return { preview: null, error: 'The engine preview is not installed on this box yet.' };
  }
  const result = await runPreviewScript(script, jobId);
  if (!result.ok) {
    return { preview: null, error: 'The engine preview did not answer.' };
  }
  const parsed = parseJsonOutput(result.stdout);
  return normalizePreview(parsed, guests);
}

/* ------------------------------------------------------------------ */
/* Roster view                                                         */
/* ------------------------------------------------------------------ */

export function unprovisionedView(): RoundtableRosterView {
  return {
    provisioned: false,
    message: 'The podcast engine has not been provisioned on this box yet.',
    jobId: null,
    showName: null,
    topic: null,
    mainQuestion: null,
    groupState: null,
    phase: 'no_job',
    headline: null,
    deadlineAt: null,
    deadlinePassed: false,
    minGuests: 0,
    maxGuests: 0,
    readyCount: 0,
    guestCount: 0,
    needsHelp: [],
    guests: [],
    canStartNow: false,
    canAddGuest: false,
    preview: null,
    previewError: null,
    serverNow: new Date().toISOString(),
  };
}

function timeLeftText(deadline: Date | null, nowMs: number): string {
  if (!deadline) return '';
  const ms = deadline.getTime() - nowMs;
  if (ms <= 0) return 'deadline passed';
  const hours = Math.floor(ms / 3600000);
  if (hours >= 1) return `${hours} hour${hours === 1 ? '' : 's'} left`;
  const minutes = Math.max(1, Math.ceil(ms / 60000));
  return `${minutes} minute${minutes === 1 ? '' : 's'} left`;
}

export async function buildRoundtableView(
  db: Database.Database,
  job: PodcastJobRow | null
): Promise<RoundtableRosterView> {
  const serverNow = new Date().toISOString();
  const base: RoundtableRosterView = {
    ...unprovisionedView(),
    provisioned: true,
    message: null,
    serverNow,
  };
  if (!job) return { ...base, message: 'No Roundtable yet.' };

  const group = readGroup(db, job.job_id);
  if (!group) {
    return { ...base, jobId: job.job_id, showName: job.show_name ?? null, message: 'No Roundtable group is set up for this episode yet.' };
  }

  const guests = readGuestRows(db, job.job_id);
  const deliveryRows = readDeliveries(db, job.job_id);
  const minGuests = requiredReadyGuests(positiveInt(group.min_guests, 0));
  const maxGuests = positiveInt(group.max_guests, 0);
  const guestCount = guests.length;
  const readyCount = guests.filter((g) => g.ready).length;
  const deadlineDate = parseEngineTime(group.deadline_at);
  const nowMs = Date.parse(serverNow);
  const deadlinePassed = deadlineDate !== null && deadlineDate.getTime() <= nowMs;
  const groupState = group.state ?? 'open';

  let phase: RoundtablePhase;
  if (groupState === 'started') phase = 'started';
  else if (groupState === 'closed') phase = 'closed';
  else if (deadlinePassed && minGuests > 0 && readyCount < minGuests) phase = 'deadline_missed';
  else phase = 'waiting';

  const includedCount = guests.filter((g) => guestIncluded(g)).length;

  let headline: string;
  if (phase === 'waiting') {
    const left = timeLeftText(deadlineDate, nowMs);
    headline = `${readyCount} of ${guestCount} ready` + (left ? ` · ${left}` : '');
  } else if (phase === 'deadline_missed') {
    headline = `${readyCount} of ${guestCount} ready · deadline passed`;
  } else if (phase === 'started') {
    headline =
      `${includedCount} of ${guestCount} in the recording` +
      (job.status === 'complete' ? ' · episode live' : ' · generating episode');
  } else {
    headline = `${readyCount} of ${guestCount} ready · closed`;
  }

  const guestViews: RoundtableGuestView[] = guests.map((guest) => {
    const included = guestIncluded(guest);
    const status = guestStatus(phase, job.status, guest.ready, included);
    return {
      displayName: guest.displayName,
      included,
      invitationLabel: invitationLabel(guest.invitation),
      answersLabel: answersLabel(guest.speaker?.answers_state ?? null),
      sampleLabel: sampleLabel(guest.speaker?.sample_state ?? null),
      deliveryLabel: deliveryLabel(deliveryRows, guest.contactId),
      statusLabel: status.label,
      statusTone: status.tone,
      needsHelpReason: guest.needsHelpReason,
    };
  });

  const needsHelp =
    phase === 'waiting' || phase === 'deadline_missed'
      ? guests
          .filter((g) => g.needsHelpReason !== null)
          .map((g) => ({ displayName: g.displayName, reason: g.needsHelpReason as string }))
      : [];

  const startEligible = phase === 'waiting' && minGuests > 0 && readyCount >= minGuests;
  let preview: RoundtablePreviewView | null = null;
  let previewError: string | null = null;
  if (startEligible) {
    const run = await runPreview(job.job_id, guests);
    preview = run.preview;
    previewError = run.error;
  }

  return {
    ...base,
    jobId: job.job_id,
    showName: job.show_name ?? null,
    topic: group.topic ?? null,
    mainQuestion: group.main_question ?? null,
    groupState,
    phase,
    headline,
    deadlineAt: group.deadline_at ?? null,
    deadlinePassed,
    minGuests,
    maxGuests,
    readyCount,
    guestCount,
    needsHelp,
    guests: guestViews,
    canStartNow: startEligible && preview !== null,
    canAddGuest: phase === 'deadline_missed' && maxGuests > 0 && guestCount < maxGuests,
    preview,
    previewError,
    serverNow,
  };
}

/* ------------------------------------------------------------------ */
/* Action preconditions (the route fails closed before sending)       */
/* ------------------------------------------------------------------ */

export interface RoundtableActionCheck {
  ok: boolean;
  error?: string;
}

/**
 * Re-read the group right before sending so a stale page cannot start,
 * extend, add to or close a roundtable that already moved on. Nothing is
 * changed here; the engine applies the event.
 */
export function checkRoundtableAction(
  db: Database.Database,
  jobId: string,
  event: RoundtableEventName
): RoundtableActionCheck {
  const group = readGroup(db, jobId);
  if (!group) return { ok: false, error: 'This episode has no roundtable group yet.' };
  if ((group.state ?? 'open') !== 'open') {
    return { ok: false, error: 'This roundtable is not open.' };
  }
  if (event === 'group_start') {
    const minGuests = requiredReadyGuests(positiveInt(group.min_guests, 0));
    const readyCount = readGuestRows(db, jobId).filter((g) => g.ready).length;
    if (readyCount < minGuests) {
      return { ok: false, error: `Start now needs at least ${minGuests} ready guests.` };
    }
  }
  if (event === 'guest_added') {
    const maxGuests = positiveInt(group.max_guests, 0);
    const guestCount = readGuestRows(db, jobId).length;
    if (maxGuests > 0 && guestCount >= maxGuests) {
      return {
        ok: false,
        error: `This roundtable already has the most guests it can hold (${maxGuests}).`,
      };
    }
  }
  return { ok: true };
}
