/**
 * Podcast Production Engine dashboard: needs-attention cases data layer.
 *
 * READ-ONLY. Two sources only:
 *   1. the `podcast_cases` table in the engine database (created by
 *      journey.py), open rows only (state open or acknowledged), and
 *   2. the file `intake-open-cases.json` beside the database (written by the
 *      survey intake reconcile check), where a survey with no episode shows
 *      up as a case.
 *
 * If the podcast_cases table does not exist yet, the read reports
 * `available` false with an empty list. The page must say it could not look,
 * never show an empty list that looks like "nothing is wrong" (F07 honest
 * outage rule).
 *
 * The serializers below are the enforcement boundary, like serializers.ts:
 * the client shape is a strict WHITELIST that never spreads a raw row, so
 * clientId, clientLabel, contactId and source never reach a client browser.
 * The cases model carries no cost fields at all.
 */

import fs from 'fs';
import path from 'path';
import type Database from 'better-sqlite3';
import { resolvePodcastDbPath } from './db';
import type { PodcastViewer } from './auth';

export type CaseState = 'open' | 'acknowledged';
export type CaseCategory = 'overdue' | 'failed' | 'unconfirmed' | 'stale' | 'waiting_on_guest';
export type CaseWaitingOn = 'guest' | 'person' | null;
export type CaseSource = 'journey' | 'intake';
export type CaseViewerKind = 'operator' | 'client';

/** Raw podcast_cases row exactly as created by journey.py (F43). Server only. */
export interface PodcastCaseRow {
  case_id: string;
  journey_id: string | null;
  client_id: string | null;
  show_name: string | null;
  contact_id: string | null;
  job_id: string | null;
  handoff: number | null;
  kind: string | null;
  state: string | null;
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

/** Raw podcast_journey row for a wait owned by a guest (F43). Server only. */
export interface PodcastJourneyWaitRow {
  journey_id: string;
  client_id: string | null;
  show_name: string | null;
  contact_id: string | null;
  job_id: string | null;
  handoff: number | null;
  state: string | null;
  owner: string | null;
  happened_at: string | null;
  updated_at: string | null;
}

/** One entry of intake-open-cases.json (F06), a survey with no episode. */
export interface IntakeOpenCaseRow {
  case_id: string;
  kind: string | null;
  contact_id: string | null;
  survey_id: string | null;
  survey_name: string | null;
  submission_id: string | null;
  invitation_id: string | null;
  submitted_at: string | null;
  first_seen_at: string | null;
  last_seen_at: string | null;
  observed_job_ids: string[];
}

/** Normalized case before the viewer-specific serializer runs. Server only. */
export interface NormalizedCase {
  caseId: string;
  journeyId: string | null;
  clientId: string | null;
  showName: string | null;
  contactId: string | null;
  jobId: string | null;
  handoff: number | null;
  kind: string;
  state: CaseState;
  owner: string | null;
  openedAt: string | null;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  lastCheckedAt: string | null;
  lastAction: string | null;
  lastActionBy: string | null;
  lastActionAt: string | null;
  outcome: string | null;
  resolvedAt: string | null;
  source: CaseSource;
  affectedGuests: number;
  affectedJobIds: string[];
}

/**
 * Serialized case. The operator gets every field; the client serializer omits
 * the operator-only keys (clientId, clientLabel, contactId, source).
 */
export interface PodcastCase {
  caseId: string;
  journeyId: string | null;
  clientId?: string | null;
  clientLabel?: string | null;
  showName: string | null;
  contactId?: string | null;
  jobId: string | null;
  handoff: number | null;
  kind: string;
  state: CaseState;
  owner: string | null;
  openedAt: string | null;
  acknowledgedBy: string | null;
  acknowledgedAt: string | null;
  lastCheckedAt: string | null;
  lastAction: string | null;
  lastActionBy: string | null;
  lastActionAt: string | null;
  outcome: string | null;
  resolvedAt: string | null;
  waitingOn: CaseWaitingOn;
  category: CaseCategory;
  affectedGuests: number;
  affectedJobIds: string[];
  source?: CaseSource;
}

/** One group of open cases: one client, one show, one cause (kind). */
export interface CaseGroup {
  clientId?: string | null;
  clientLabel?: string | null;
  showName: string | null;
  cause: string;
  kind: string;
  state: CaseState;
  owner: string | null;
  openedAt: string | null;
  affectedGuests: number;
  affectedJobIds: string[];
  caseIds: string[];
  count: number;
  cases: PodcastCase[];
}

/** Keys only the operator serializer may emit. */
export const CASE_OPERATOR_ONLY_KEYS = [
  'clientId',
  'clientLabel',
  'contactId',
  'source',
] as const;

/* ------------------------------------------------------------------ */
/* Reads                                                               */
/* ------------------------------------------------------------------ */

function tableExists(db: Database.Database, name: string): boolean {
  try {
    const row = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name) as { name: string } | undefined;
    return row !== undefined;
  } catch {
    return false;
  }
}

export interface PodcastCasesRead {
  available: boolean;
  rows: PodcastCaseRow[];
}

/** Open cases from the podcast_cases table; available false when it is absent. */
export function readPodcastCases(db: Database.Database | null): PodcastCasesRead {
  if (!db) return { available: false, rows: [] };
  if (!tableExists(db, 'podcast_cases')) return { available: false, rows: [] };
  try {
    const rows = db
      .prepare(
        "SELECT * FROM podcast_cases WHERE state IS NULL OR state IN ('open', 'acknowledged') " +
          'ORDER BY opened_at ASC, case_id ASC'
      )
      .all() as PodcastCaseRow[];
    return { available: true, rows };
  } catch {
    return { available: false, rows: [] };
  }
}

function stringOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Open cases from intake-open-cases.json; a missing or unreadable file is
 * empty. Like the engine's own loader, accept a JSON list or an object with
 * a cases list.
 */
export function readIntakeOpenCases(): { available: boolean; rows: IntakeOpenCaseRow[] } {
  try {
    const filePath = path.join(path.dirname(resolvePodcastDbPath()), 'intake-open-cases.json');
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const list: unknown = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { cases?: unknown }).cases)
        ? (parsed as { cases: unknown[] }).cases
        : null;
    if (!Array.isArray(list)) return { available: false, rows: [] };
    const rows: IntakeOpenCaseRow[] = [];
    for (const item of list) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const rec = item as Record<string, unknown>;
      const caseId = stringOrNull(rec.case_id);
      if (!caseId) continue;
      rows.push({
        case_id: caseId,
        kind: stringOrNull(rec.kind),
        contact_id: stringOrNull(rec.contact_id),
        survey_id: stringOrNull(rec.survey_id),
        survey_name: stringOrNull(rec.survey_name),
        submission_id: stringOrNull(rec.submission_id),
        invitation_id: stringOrNull(rec.invitation_id),
        submitted_at: stringOrNull(rec.submitted_at),
        first_seen_at: stringOrNull(rec.first_seen_at),
        last_seen_at: stringOrNull(rec.last_seen_at),
        observed_job_ids: Array.isArray(rec.observed_job_ids)
          ? rec.observed_job_ids.filter((x): x is string => typeof x === 'string')
          : [],
      });
    }
    return { available: true, rows };
  } catch {
    return { available: false, rows: [] };
  }
}

/**
 * Waits on a guest from podcast_journey: state waiting_on_person owned by a
 * guest (F43 owner column). Waits owned by the operator or the engine are kept
 * apart and never listed as waits on guests.
 */
export function readJourneyGuestWaits(db: Database.Database | null): PodcastJourneyWaitRow[] {
  if (!db) return [];
  if (!tableExists(db, 'podcast_journey')) return [];
  try {
    return db
      .prepare(
        "SELECT * FROM podcast_journey WHERE state = 'waiting_on_person' AND owner = 'guest' " +
          'ORDER BY journey_id ASC, handoff ASC'
      )
      .all() as PodcastJourneyWaitRow[];
  } catch {
    return [];
  }
}

/* ------------------------------------------------------------------ */
/* Normalization and classification                                    */
/* ------------------------------------------------------------------ */

function toCaseState(value: string | null): CaseState {
  return value === 'acknowledged' ? 'acknowledged' : 'open';
}

function toHandoff(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim().length > 0) {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function normalizeJourneyCase(row: PodcastCaseRow): NormalizedCase {
  const caseId = String(row.case_id);
  const jobId = stringOrNull(row.job_id);
  const contactId = stringOrNull(row.contact_id);
  return {
    caseId,
    journeyId: stringOrNull(row.journey_id),
    clientId: stringOrNull(row.client_id),
    showName: stringOrNull(row.show_name),
    contactId,
    jobId,
    handoff: toHandoff(row.handoff),
    kind: stringOrNull(row.kind) ?? 'unknown',
    state: toCaseState(row.state),
    owner: stringOrNull(row.owner),
    openedAt: stringOrNull(row.opened_at),
    acknowledgedBy: stringOrNull(row.acknowledged_by),
    acknowledgedAt: stringOrNull(row.acknowledged_at),
    lastCheckedAt: stringOrNull(row.last_checked_at),
    lastAction: stringOrNull(row.last_action),
    lastActionBy: stringOrNull(row.last_action_by),
    lastActionAt: stringOrNull(row.last_action_at),
    outcome: stringOrNull(row.outcome),
    resolvedAt: stringOrNull(row.resolved_at),
    source: 'journey',
    affectedGuests: 1,
    affectedJobIds: jobId ? [jobId] : [],
  };
}

function normalizeIntakeCase(row: IntakeOpenCaseRow, clientId: string | null): NormalizedCase {
  return {
    caseId: row.case_id,
    journeyId: null,
    // The file sits beside this box's database, so the box's client owns it.
    clientId,
    showName: null,
    contactId: row.contact_id,
    jobId: null,
    handoff: null,
    kind: row.kind ?? 'missing',
    state: 'open',
    owner: null,
    openedAt: row.first_seen_at ?? row.submitted_at,
    acknowledgedBy: null,
    acknowledgedAt: null,
    lastCheckedAt: row.last_seen_at,
    lastAction: null,
    lastActionBy: null,
    lastActionAt: null,
    outcome: null,
    resolvedAt: null,
    source: 'intake',
    affectedGuests: 1,
    affectedJobIds: row.observed_job_ids,
  };
}

const JOURNEY_WAIT_KIND = 'waiting_on_guest';

function normalizeJourneyWaitCase(
  row: PodcastJourneyWaitRow,
  clientId: string | null
): NormalizedCase {
  const jobId = stringOrNull(row.job_id);
  return {
    // No podcast_cases row exists for a guest wait: the empty case id keeps
    // Acknowledge off, so nothing is acknowledged that the engine cannot find.
    caseId: '',
    journeyId: stringOrNull(row.journey_id),
    // A wait on a lead with no job yet carries no client id; like the intake
    // file beside this database, the box's own client owns it.
    clientId: stringOrNull(row.client_id) ?? clientId,
    showName: stringOrNull(row.show_name),
    contactId: stringOrNull(row.contact_id),
    jobId,
    handoff: toHandoff(row.handoff),
    kind: JOURNEY_WAIT_KIND,
    state: 'open',
    owner: 'guest',
    openedAt: stringOrNull(row.happened_at),
    acknowledgedBy: null,
    acknowledgedAt: null,
    lastCheckedAt: stringOrNull(row.updated_at),
    lastAction: null,
    lastActionBy: null,
    lastActionAt: null,
    outcome: null,
    resolvedAt: null,
    source: 'journey',
    affectedGuests: 1,
    affectedJobIds: jobId ? [jobId] : [],
  };
}

function timeValue(iso: string | null): number {
  if (!iso) return Number.POSITIVE_INFINITY;
  const parsed = Date.parse(/Z|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : iso.replace(' ', 'T') + 'Z');
  return Number.isNaN(parsed) ? Number.POSITIVE_INFINITY : parsed;
}

/** Sort: most guests affected first, then the oldest wait first. */
export function compareCases(a: { affectedGuests: number; openedAt: string | null }, b: { affectedGuests: number; openedAt: string | null }): number {
  if (b.affectedGuests !== a.affectedGuests) return b.affectedGuests - a.affectedGuests;
  return timeValue(a.openedAt) - timeValue(b.openedAt);
}

/**
 * Classify a case from its kind text. A wait on a guest is its own category
 * (never a failure); everything else is one of the attention causes.
 * waitingOn names who the case is waiting on: guest for a wait on a guest,
 * person when a person must act.
 */
export function classifyCaseKind(kind: string): { category: CaseCategory; waitingOn: CaseWaitingOn } {
  const k = kind.trim().toLowerCase();
  if (k.length === 0) return { category: 'overdue', waitingOn: null };
  // Internal review and approval waits are on a person, not on a guest.
  if (k.includes('review') || k.includes('approval')) {
    return { category: 'overdue', waitingOn: 'person' };
  }
  if (k.includes('wait')) {
    // A wait on a person (such as waiting_on_person) is not a wait on a guest.
    if (k.includes('guest') || k.includes('voice') || k.includes('group') || k.includes('answer') || k.includes('record') || k.includes('input') || k === 'waiting') {
      return { category: 'waiting_on_guest', waitingOn: 'guest' };
    }
    return { category: 'overdue', waitingOn: 'person' };
  }
  if (k.includes('unconfirm')) return { category: 'unconfirmed', waitingOn: 'person' };
  if (k.includes('fail') || k.includes('error')) return { category: 'failed', waitingOn: 'person' };
  if (k.includes('stale')) return { category: 'stale', waitingOn: 'person' };
  if (k.includes('link')) return { category: 'failed', waitingOn: 'person' };
  // late, overdue, deadline, missing and ambiguous are all waits past their time.
  return { category: 'overdue', waitingOn: 'person' };
}

/* ------------------------------------------------------------------ */
/* The combined read                                                   */
/* ------------------------------------------------------------------ */

export interface CasesRead {
  available: boolean;
  cases: NormalizedCase[];
  reason: string | null;
}

/**
 * Open cases from all sources, normalized and sorted: the journey cases
 * table, the intake file, and guest-owned waits from podcast_journey (a guest
 * wait gets no case in the engine, SPEC 651). available false only when the
 * cases table cannot be read; a missing intake file or journey table simply
 * contributes nothing.
 */
export function listCases(db: Database.Database | null, clientId: string | null): CasesRead {
  const table = readPodcastCases(db);
  if (!table.available) {
    return { available: false, cases: [], reason: 'The cases table is not available yet' };
  }
  const cases: NormalizedCase[] = [];
  const seen = new Set<string>();
  // Stops a journey case already covers: contact waiting at handoff 3 or 4.
  // A later intake row for the same stop would otherwise show twice.
  const journeyStopped = new Set<string>();
  // Journey stops that already have a case row; their guest wait is left to it.
  const caseStops = new Set<string>();
  const intake = readIntakeOpenCases();
  const intakeIds = new Set(intake.rows.map((row) => row.case_id));
  for (const row of table.rows) {
    if (typeof row.case_id !== 'string' || row.case_id.length === 0) continue;
    const c = normalizeJourneyCase(row);
    if (seen.has(c.caseId)) continue;
    // A survey with no episode has no job, so the sweep stores its journey
    // case with client_id NULL. The intake file beside this box's database
    // holds the same case for this box's client: carry that client id before
    // the intake copy is deduplicated away, so the box's own viewer still sees
    // it and another client never matches it.
    if (c.clientId === null && intakeIds.has(c.caseId)) c.clientId = clientId;
    seen.add(c.caseId);
    cases.push(c);
    if (c.journeyId !== null && c.handoff !== null) {
      caseStops.add(`${c.journeyId}\u0000${c.handoff}`);
    }
    if (c.contactId && (c.handoff === 3 || c.handoff === 4) && !c.jobId) {
      journeyStopped.add(`${c.contactId}\u0000${c.handoff}`);
    }
  }
  for (const row of intake.rows) {
    if (seen.has(row.case_id)) continue;
    if (row.contact_id && (journeyStopped.has(`${row.contact_id}\u00003`) || journeyStopped.has(`${row.contact_id}\u00004`))) {
      continue;
    }
    seen.add(row.case_id);
    cases.push(normalizeIntakeCase(row, clientId));
  }
  for (const row of readJourneyGuestWaits(db)) {
    const journeyId = stringOrNull(row.journey_id);
    if (!journeyId) continue;
    const handoff = toHandoff(row.handoff);
    if (handoff !== null && caseStops.has(`${journeyId}\u0000${handoff}`)) continue;
    cases.push(normalizeJourneyWaitCase(row, clientId));
  }
  cases.sort(compareCases);
  return { available: true, cases, reason: null };
}

/** Client viewers see only cases belonging to their own client. */
export function visibleCases(cases: NormalizedCase[], viewerKind: CaseViewerKind, clientId: string | null): NormalizedCase[] {
  if (viewerKind === 'operator') return cases;
  if (!clientId) return [];
  return cases.filter((c) => c.clientId !== null && c.clientId === clientId);
}

/* ------------------------------------------------------------------ */
/* Serializers: operator vs client (strict whitelist)                  */
/* ------------------------------------------------------------------ */

/**
 * Operator-verbose case: every field. clientLabel falls back to clientId
 * because a case row carries no display label for its client.
 */
export function toOperatorCase(c: NormalizedCase): PodcastCase {
  const { category, waitingOn } = classifyCaseKind(c.kind);
  return {
    caseId: c.caseId,
    journeyId: c.journeyId,
    clientId: c.clientId,
    clientLabel: c.clientId,
    showName: c.showName,
    contactId: c.contactId,
    jobId: c.jobId,
    handoff: c.handoff,
    kind: c.kind,
    state: c.state,
    owner: c.owner,
    openedAt: c.openedAt,
    acknowledgedBy: c.acknowledgedBy,
    acknowledgedAt: c.acknowledgedAt,
    lastCheckedAt: c.lastCheckedAt,
    lastAction: c.lastAction,
    lastActionBy: c.lastActionBy,
    lastActionAt: c.lastActionAt,
    outcome: c.outcome,
    resolvedAt: c.resolvedAt,
    waitingOn,
    category,
    affectedGuests: c.affectedGuests,
    affectedJobIds: [...c.affectedJobIds],
    source: c.source,
  };
}

/**
 * Client case: strict whitelist, never a spread. Omits clientId,
 * clientLabel, contactId and source; no cost field exists or is emitted.
 */
export function toClientCase(c: NormalizedCase): PodcastCase {
  const { category, waitingOn } = classifyCaseKind(c.kind);
  return {
    caseId: c.caseId,
    journeyId: c.journeyId,
    showName: c.showName,
    jobId: c.jobId,
    handoff: c.handoff,
    kind: c.kind,
    state: c.state,
    owner: c.owner,
    openedAt: c.openedAt,
    acknowledgedBy: c.acknowledgedBy,
    acknowledgedAt: c.acknowledgedAt,
    lastCheckedAt: c.lastCheckedAt,
    lastAction: c.lastAction,
    lastActionBy: c.lastActionBy,
    lastActionAt: c.lastActionAt,
    outcome: c.outcome,
    resolvedAt: c.resolvedAt,
    waitingOn,
    category,
    affectedGuests: c.affectedGuests,
    affectedJobIds: [...c.affectedJobIds],
  };
}

/**
 * Group serialized open cases by client (operator only), show and cause
 * (kind). Groups and their cases are sorted by guests affected, then oldest.
 */
export function groupCases(cases: PodcastCase[], viewerKind: CaseViewerKind): CaseGroup[] {
  const groups = new Map<string, CaseGroup>();
  for (const c of cases) {
    const clientKey = viewerKind === 'operator' ? (c.clientId ?? '') : '';
    const key = `${clientKey}\u0000${c.showName ?? ''}\u0000${c.kind}`;
    let g = groups.get(key);
    if (!g) {
      const fresh: CaseGroup = {
        showName: c.showName,
        cause: c.kind,
        kind: c.kind,
        state: c.state,
        owner: c.owner,
        openedAt: c.openedAt,
        affectedGuests: 0,
        affectedJobIds: [],
        caseIds: [],
        count: 0,
        cases: [],
      };
      if (viewerKind === 'operator') {
        fresh.clientId = c.clientId ?? null;
        fresh.clientLabel = c.clientLabel ?? null;
      }
      g = fresh;
      groups.set(key, g);
    }
    g.cases.push(c);
    g.count += 1;
    // A guest wait has no podcast_cases row and no case id to acknowledge.
    if (c.caseId) g.caseIds.push(c.caseId);
    g.affectedGuests += c.affectedGuests;
    for (const id of c.affectedJobIds) {
      if (!g.affectedJobIds.includes(id)) g.affectedJobIds.push(id);
    }
    if (c.state === 'open') g.state = 'open';
    if (g.owner === null && c.owner !== null) g.owner = c.owner;
    if (c.openedAt && timeValue(c.openedAt) < timeValue(g.openedAt)) g.openedAt = c.openedAt;
  }
  const out = [...groups.values()];
  out.sort(compareCases);
  return out;
}

/* ------------------------------------------------------------------ */
/* KPI tile counts (same rows the Needs attention list renders)        */
/* ------------------------------------------------------------------ */

export interface CaseTileCounts {
  needsAttention: number;
  waitingOnGuests: number;
  deliveryOutstanding: number;
}

function isWaitingGroup(group: CaseGroup): boolean {
  return classifyCaseKind(group.kind).category === 'waiting_on_guest';
}

/** Same delivery rule NeedsAttention applies to a group and its nested cases. */
function isDeliveryGroup(group: CaseGroup): boolean {
  if (group.kind.toLowerCase().includes('deliver')) return true;
  if (classifyCaseKind(group.kind).category === 'unconfirmed') return true;
  return group.cases.some((c) => c.handoff === 9);
}

/**
 * F49: the three case-backed KPI tile counts, counted over the same visible
 * cases, grouping and classification the Needs attention list renders, so
 * each tile count always equals the list it opens: Needs attention is the
 * failure rows, Delivery outstanding the delivery rows among them, and Waiting
 * on guests the guest wait rows.
 */
export function countVisibleCaseRows(
  cases: PodcastCase[],
  viewerKind: CaseViewerKind
): CaseTileCounts {
  let needsAttention = 0;
  let waitingOnGuests = 0;
  let deliveryOutstanding = 0;
  for (const group of groupCases(cases, viewerKind)) {
    if (isWaitingGroup(group)) {
      waitingOnGuests += 1;
      continue;
    }
    needsAttention += 1;
    if (isDeliveryGroup(group)) deliveryOutstanding += 1;
  }
  return { needsAttention, waitingOnGuests, deliveryOutstanding };
}

/* ------------------------------------------------------------------ */
/* Viewer identity                                                     */
/* ------------------------------------------------------------------ */

export interface ViewerIdentity {
  kind: CaseViewerKind;
  name: string | null;
}

/**
 * The authenticated viewer's name, re-derived from the session (never from
 * a request body): operator email, or operator when the email is absent;
 * client token label when one is set, else the box's client id.
 */
export function viewerIdentity(
  viewer: PodcastViewer,
  db: Database.Database | null,
  clientId: string | null
): ViewerIdentity {
  if (viewer.kind === 'operator') {
    return { kind: 'operator', name: viewer.email ?? 'operator' };
  }
  if (viewer.kind === 'client') {
    let label: string | null = null;
    try {
      if (db) {
        const row = db
          .prepare('SELECT label FROM podcast_dashboard_tokens WHERE token_id = ?')
          .get(viewer.tokenId) as { label: string | null } | undefined;
        label = typeof row?.label === 'string' && row.label.trim().length > 0 ? row.label.trim() : null;
      }
    } catch {
      label = null;
    }
    return { kind: 'client', name: label ?? clientId };
  }
  return { kind: 'client', name: null };
}
