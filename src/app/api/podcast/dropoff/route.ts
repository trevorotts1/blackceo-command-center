import { NextRequest, NextResponse } from 'next/server';
import type Database from 'better-sqlite3';
import { getPodcastReadDb, resolvePodcastClientId } from '@/lib/podcast/db';
import { viewerFromRequest } from '@/lib/podcast/auth';
import type { DropoffData, DropoffGroup, StepCount } from './types';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

const NO_STORE = { 'Cache-Control': 'no-store' };
const TABLE_JOURNEY = 'podcast_journey';
const TABLE_JOBS = 'podcast_jobs';
const TABLE_SPEAKERS = 'podcast_speakers';

/** Fixed product values from the 2027 podcast update spec, wave 4. */
const PRODUCT_LABELS: Record<string, string> = {
  basic: 'Basic',
  duo: 'Duo',
  roundtable: 'Roundtable',
};

const PRODUCT_ORDER = ['basic', 'duo', 'roundtable', 'unknown'];

interface JourneyRow {
  journey_id: string;
  client_id: string;
  show_name: string | null;
  contact_id: string | null;
  submission_ref: string | null;
  invitation_id: string | null;
  job_id: string | null;
  handoff: number;
  state: string;
  evidence: string | null;
  happened_at: string | null;
  expected_next: string | null;
  deadline_at: string | null;
  owner: string | null;
  updated_at: string | null;
}

interface ParsedRow {
  row: JourneyRow;
  ev: Record<string, unknown>;
  handoff: number;
}

interface Tally {
  journeys: number;
  finishedSurveys: number;
  savedAnswers: number;
  micPermissionRefusals: number;
  goodRecordings: number;
  published: number;
  confirmedDelivered: number;
  waitingSeconds: number;
  productionSeconds: number;
}

interface JourneySummary {
  product: string;
  leadSource: string;
  finishedSurvey: boolean;
  savedAnswers: boolean;
  micPermissionRefused: boolean;
  goodRecording: boolean;
  published: boolean;
  confirmedDelivered: boolean;
  waitingSeconds: number;
  productionSeconds: number;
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

function columnExists(db: Database.Database, table: string, column: string): boolean {
  try {
    const cols = db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
    return cols.some((c) => c.name === column);
  } catch {
    return false;
  }
}

function parseEvidence(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function positiveNumber(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Engine timestamps are UTC, sometimes with a space separator and no zone. */
function parseTime(value: string | null): number | null {
  if (!value) return null;
  const normalized = value.includes('T') ? value : value.replace(' ', 'T');
  const withZone = /Z$|[+-]\d{2}:?\d{2}$/.test(normalized) ? normalized : normalized + 'Z';
  const ms = Date.parse(withZone);
  return Number.isNaN(ms) ? null : ms;
}

function guestsReady(ev: Record<string, unknown>): number {
  const guests = ev.guests;
  if (guests && typeof guests === 'object' && !Array.isArray(guests)) {
    return positiveNumber((guests as Record<string, unknown>).ready);
  }
  if (Array.isArray(guests)) {
    return guests.filter(
      (g) =>
        g !== null &&
        typeof g === 'object' &&
        text((g as Record<string, unknown>).sample_state) === 'ready'
    ).length;
  }
  return 0;
}

interface GuestAnswerRows {
  /** job_id -> guest speaker contact ids ('' when the row has no contact_id). */
  guests: Map<string, Set<string>>;
  /** job_id -> guest speaker contact ids whose answers_state is saved or finished. */
  saved: Map<string, Set<string>>;
}

/** Guest speaker rows from podcast_speakers (read only, written by F30/F52). */
function readGuestAnswerRows(db: Database.Database): GuestAnswerRows {
  const guests = new Map<string, Set<string>>();
  const saved = new Map<string, Set<string>>();
  if (
    !tableExists(db, TABLE_SPEAKERS) ||
    !columnExists(db, TABLE_SPEAKERS, 'answers_state') ||
    !columnExists(db, TABLE_SPEAKERS, 'role')
  ) {
    return { guests, saved };
  }
  try {
    const rows = db
      .prepare("SELECT job_id, contact_id, answers_state FROM podcast_speakers WHERE role = 'guest'")
      .all() as Array<{ job_id: string | null; contact_id: string | null; answers_state: string | null }>;
    for (const r of rows) {
      const jobId = text(r.job_id);
      if (!jobId) continue;
      const contactId = text(r.contact_id);
      let jobGuests = guests.get(jobId);
      if (!jobGuests) {
        jobGuests = new Set<string>();
        guests.set(jobId, jobGuests);
      }
      jobGuests.add(contactId);
      const state = text(r.answers_state).toLowerCase();
      if (state === 'saved' || state === 'finished') {
        let jobSaved = saved.get(jobId);
        if (!jobSaved) {
          jobSaved = new Set<string>();
          saved.set(jobId, jobSaved);
        }
        jobSaved.add(contactId);
      }
    }
  } catch {
    // A missing or unreadable speakers table reads as no guest rows yet.
  }
  return { guests, saved };
}

/**
 * Saved answers for one journey from podcast_speakers. When the journey names
 * a guest speaker on its job, only that guest's own row decides; otherwise any
 * guest on the job does. A boolean per journey, so one guest is never counted
 * twice (several handoff rows, or several guests on one job).
 */
function journeyGuestAnswersSaved(parsed: ParsedRow[], guestAnswers: GuestAnswerRows): boolean {
  for (const p of parsed) {
    const jobId = text(p.row.job_id);
    if (!jobId) continue;
    const jobGuests = guestAnswers.guests.get(jobId);
    const jobSaved = guestAnswers.saved.get(jobId);
    if (!jobGuests || !jobSaved) continue;
    const contactId = text(p.row.contact_id);
    if (contactId && jobGuests.has(contactId)) {
      if (jobSaved.has(contactId)) return true;
      continue;
    }
    if (jobSaved.size > 0) return true;
  }
  return false;
}

function journeyTime(parsed: ParsedRow[]): { waitingSeconds: number; productionSeconds: number } {
  let waitingSeconds = 0;
  let productionSeconds = 0;
  const byHandoff = new Map<number, ParsedRow>();
  for (const p of parsed) byHandoff.set(p.handoff, p);
  const h4 = byHandoff.get(4);
  const h4Time = h4 ? parseTime(h4.row.happened_at) : null;

  for (const p of parsed) {
    const { row, ev, handoff } = p;
    const paused = positiveNumber(ev.paused_total_seconds);
    const updated = parseTime(row.updated_at);

    if (row.state === 'waiting_on_person' && (row.owner === 'guest' || row.owner === 'operator')) {
      // Time a guest or an operator held the journey. happened_at can be null
      // (handoff 6 guest_pending); then the wait began when the last completed
      // handoff finished.
      let start = parseTime(row.happened_at);
      if (start === null) {
        let best = -1;
        for (const other of parsed) {
          if (other.handoff < handoff && other.row.state === 'ok') {
            const t = parseTime(other.row.happened_at);
            if (t !== null && other.handoff > best) {
              best = other.handoff;
              start = t;
            }
          }
        }
      }
      if (start !== null && updated !== null && updated > start) {
        waitingSeconds += (updated - start) / 1000;
      }
      if (paused > 0) waitingSeconds += paused;
      continue;
    }

    // Paused time already banked on a finished stage is waiting, not production.
    if (paused > 0) waitingSeconds += paused;

    if (row.state === 'failed') continue;

    // Production is handoff 5 (writing and artwork) and handoff 6 (voice and
    // audio). The clock starts when handoff 4 created the job, or when
    // handoff 5 finished for handoff 6.
    if (handoff === 5 || handoff === 6) {
      let start = h4Time;
      if (handoff === 6) {
        const h5 = byHandoff.get(5);
        const h5Time = h5 && h5.row.state === 'ok' ? parseTime(h5.row.happened_at) : null;
        if (h5Time !== null) start = h5Time;
      }
      const end = row.state === 'ok' ? parseTime(row.happened_at) : updated;
      if (start !== null && end !== null && end > start) {
        productionSeconds += Math.max(0, (end - start) / 1000 - paused);
      }
    }
  }
  return { waitingSeconds, productionSeconds };
}

function summarizeJourney(
  rows: JourneyRow[],
  jobProducts: Map<string, string>,
  guestAnswers: GuestAnswerRows
): JourneySummary {
  const parsed: ParsedRow[] = rows.map((row) => ({
    row,
    ev: parseEvidence(row.evidence),
    handoff: Number(row.handoff),
  }));
  const evidenceList = parsed.map((p) => p.ev);
  const proof = (name: string): boolean => evidenceList.some((ev) => ev.proof === name);

  // podcast_journey carries no product column, so the product comes from the
  // journey evidence when present and otherwise from the journey's job row.
  let product = '';
  for (const ev of evidenceList) {
    const value = text(ev.product);
    if (value) {
      product = value.toLowerCase();
      break;
    }
  }
  if (!product) {
    for (const p of parsed) {
      const jobProduct = p.row.job_id ? jobProducts.get(p.row.job_id) : undefined;
      if (jobProduct) {
        product = jobProduct;
        break;
      }
    }
  }
  if (!product) product = 'unknown';

  let leadSource = '';
  for (const ev of evidenceList) {
    const value = text(ev.lead_source) || text(ev.leadSource);
    if (value) {
      leadSource = value;
      break;
    }
  }
  if (!leadSource) leadSource = 'unknown';

  const finishedSurvey = proof('survey_submitted') || proof('intake_receipt');
  const savedAnswers =
    evidenceList.some(
      (ev) =>
        ev.answers_saved === true ||
        ev.proof === 'answers_saved' ||
        ev.answers_state === 'saved' ||
        ev.answers_state === 'finished'
    ) || journeyGuestAnswersSaved(parsed, guestAnswers);
  const micPermissionRefused = evidenceList.some(
    (ev) =>
      ev.mic_permission === 'refused' ||
      ev.mic_permission_refused === true ||
      ev.mic_problem === 'blocked' ||
      ev.proof === 'mic_permission_refused' ||
      ev.mic === 'refused'
  );
  const goodRecording =
    parsed.some((p) => p.handoff === 6 && guestsReady(p.ev) > 0) ||
    evidenceList.some(
      (ev) =>
        ev.proof === 'voice_uploaded' ||
        ev.sample_state === 'ready' ||
        ev.recording === 'good' ||
        ev.good_recording === true
    );
  const published =
    parsed.some((p) => p.handoff === 7 && p.row.state === 'ok') || proof('publishing_live');
  const confirmedDelivered =
    parsed.some((p) => p.handoff === 9 && p.row.state === 'ok') || proof('delivered');

  const { waitingSeconds, productionSeconds } = journeyTime(parsed);
  return {
    product,
    leadSource,
    finishedSurvey,
    savedAnswers,
    micPermissionRefused,
    goodRecording,
    published,
    confirmedDelivered,
    waitingSeconds,
    productionSeconds,
  };
}

function emptyTally(): Tally {
  return {
    journeys: 0,
    finishedSurveys: 0,
    savedAnswers: 0,
    micPermissionRefusals: 0,
    goodRecordings: 0,
    published: 0,
    confirmedDelivered: 0,
    waitingSeconds: 0,
    productionSeconds: 0,
  };
}

function addToTally(tally: Tally, s: JourneySummary): void {
  tally.journeys += 1;
  if (s.finishedSurvey) tally.finishedSurveys += 1;
  if (s.savedAnswers) tally.savedAnswers += 1;
  if (s.micPermissionRefused) tally.micPermissionRefusals += 1;
  if (s.goodRecording) tally.goodRecordings += 1;
  if (s.published) tally.published += 1;
  if (s.confirmedDelivered) tally.confirmedDelivered += 1;
  tally.waitingSeconds += s.waitingSeconds;
  tally.productionSeconds += s.productionSeconds;
}

function stepCount(count: number, starts: number): StepCount {
  return {
    count,
    percent: starts > 0 ? Math.round((count / starts) * 100) : 0,
  };
}

function toGroupReport(key: string, label: string, tally: Tally): DropoffGroup {
  const starts = tally.journeys;
  return {
    key,
    label,
    journeys: starts,
    steps: {
      starts: stepCount(starts, starts),
      finishedSurveys: stepCount(tally.finishedSurveys, starts),
      savedAnswers: stepCount(tally.savedAnswers, starts),
      micPermissionRefusals: stepCount(tally.micPermissionRefusals, starts),
      goodRecordings: stepCount(tally.goodRecordings, starts),
      published: stepCount(tally.published, starts),
      confirmedDelivered: stepCount(tally.confirmedDelivered, starts),
    },
    waitingSeconds: Math.round(tally.waitingSeconds),
    productionSeconds: Math.round(tally.productionSeconds),
  };
}

function productLabel(key: string): string {
  if (PRODUCT_LABELS[key]) return PRODUCT_LABELS[key];
  return key === 'unknown' ? 'Unknown product' : key;
}

function productRank(key: string): number {
  const idx = PRODUCT_ORDER.indexOf(key);
  return idx === -1 ? PRODUCT_ORDER.length : idx;
}

function readJobProducts(db: Database.Database, clientId: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!tableExists(db, TABLE_JOBS) || !columnExists(db, TABLE_JOBS, 'product')) return map;
  try {
    const rows = db
      .prepare('SELECT job_id, product FROM podcast_jobs WHERE client_id = ?')
      .all(clientId) as Array<{ job_id: string; product: string | null }>;
    for (const r of rows) {
      const value = text(r.product);
      if (r.job_id && value) map.set(r.job_id, value.toLowerCase());
    }
  } catch {
    // Without job rows the product falls back to the journey evidence.
  }
  return map;
}

/**
 * GET /api/podcast/dropoff
 *
 * F57 step 1 to 3: where guests drop out. Operators only. Built read-only
 * from the podcast_journey table (F43), one row per journey and handoff:
 *   starts               every recorded journey (a journey starts at the survey)
 *   finishedSurveys      evidence proof survey_submitted or intake_receipt
 *   savedAnswers         evidence answers_saved true, proof answers_saved or
 *                        answers_state saved or finished, or a podcast_speakers
 *                        guest row whose answers_state is saved or finished
 *                        (counted once per journey)
 *   micPermissionRefusals evidence mic_permission refused, mic_problem blocked,
 *                        proof mic_permission_refused or mic refused
 *   goodRecordings       handoff 6 guests ready above zero, proof voice_uploaded,
 *                        sample_state ready or recording good
 *   published            handoff 7 ok or proof publishing_live
 *   confirmedDelivered   handoff 9 ok or proof delivered
 * Every step reports the count and the percent of that group's starts. Time
 * waiting on people and time in production are summed apart: waiting counts
 * waiting_on_person rows owned by a guest or an operator plus banked
 * paused_total_seconds; production counts handoffs 5 and 6 minus that pause.
 * A missing database or missing journey table returns dataAvailable false with
 * empty lists, never zeros (F07 outage rule).
 */
export function GET(req: NextRequest): NextResponse {
  const viewer = viewerFromRequest(req);
  if (viewer.kind !== 'operator') {
    return NextResponse.json({ error: 'Access unavailable' }, { status: 401, headers: NO_STORE });
  }

  const unavailable: DropoffData = {
    dataAvailable: false,
    generatedAt: new Date().toISOString(),
    journeys: 0,
    byProduct: [],
    byLeadSource: [],
    time: null,
  };

  const db = getPodcastReadDb();
  const clientId = db ? resolvePodcastClientId(db) : null;
  if (!db || !clientId || !tableExists(db, TABLE_JOURNEY)) {
    return NextResponse.json(unavailable, { headers: NO_STORE });
  }

  let rows: JourneyRow[];
  try {
    rows = db
      .prepare(
        'SELECT journey_id, client_id, show_name, contact_id, submission_ref, invitation_id, ' +
          'job_id, handoff, state, evidence, happened_at, expected_next, deadline_at, owner, ' +
          'updated_at FROM podcast_journey WHERE client_id = ? ' +
          'ORDER BY journey_id ASC, handoff ASC'
      )
      .all(clientId) as JourneyRow[];
  } catch {
    return NextResponse.json(unavailable, { headers: NO_STORE });
  }

  const jobProducts = readJobProducts(db, clientId);
  const guestAnswers = readGuestAnswerRows(db);

  const byJourney = new Map<string, JourneyRow[]>();
  for (const row of rows) {
    if (!row.journey_id) continue;
    const existing = byJourney.get(row.journey_id);
    if (existing) existing.push(row);
    else byJourney.set(row.journey_id, [row]);
  }

  const productTallies = new Map<string, Tally>();
  const leadTallies = new Map<string, Tally>();
  let totalWaiting = 0;
  let totalProduction = 0;
  let journeysWaiting = 0;
  let journeysInProduction = 0;

  for (const journeyRows of byJourney.values()) {
    const summary = summarizeJourney(journeyRows, jobProducts, guestAnswers);

    const pTally = productTallies.get(summary.product) ?? emptyTally();
    addToTally(pTally, summary);
    productTallies.set(summary.product, pTally);

    const lTally = leadTallies.get(summary.leadSource) ?? emptyTally();
    addToTally(lTally, summary);
    leadTallies.set(summary.leadSource, lTally);

    totalWaiting += summary.waitingSeconds;
    totalProduction += summary.productionSeconds;
    if (summary.waitingSeconds > 0) journeysWaiting += 1;
    if (summary.productionSeconds > 0) journeysInProduction += 1;
  }

  const byProduct = [...productTallies.entries()]
    .map(([key, tally]) => toGroupReport(key, productLabel(key), tally))
    .sort((a, b) => productRank(a.key) - productRank(b.key) || a.label.localeCompare(b.label));

  const byLeadSource = [...leadTallies.entries()]
    .map(([key, tally]) => toGroupReport(key, key === 'unknown' ? 'Unknown source' : key, tally))
    .sort((a, b) => b.journeys - a.journeys || a.label.localeCompare(b.label));

  const data: DropoffData = {
    dataAvailable: true,
    generatedAt: new Date().toISOString(),
    journeys: byJourney.size,
    byProduct,
    byLeadSource,
    time: {
      waitingSeconds: Math.round(totalWaiting),
      productionSeconds: Math.round(totalProduction),
      journeysWaiting,
      journeysInProduction,
    },
  };
  return NextResponse.json(data, { headers: NO_STORE });
}
