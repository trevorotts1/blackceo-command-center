/**
 * The owner's morning report (CORE-18, plan section 10; requirement 10).
 *
 * Once a day, at OWNER_MORNING_REPORT_TIME (default 07:30) in the client's own
 * time zone (TRUST_ENGINE_TIMEZONE, the zone quiet hours already use), send the
 * owner ONE plain message: what the company did yesterday, what is going on now,
 * what waits on the owner, what is stuck on our side, and the team's ideas.
 *
 * The facts are built from the Command Center's own records with NO model call,
 * so the report still goes out when a model is down. CORE-19's step then asks
 * the CEO once for up to three recommendations built from these same facts and
 * the owner's goals; they ride before the action line, and any failure, timeout
 * or empty answer leaves the facts-only report unchanged.
 *
 * No spam, as rules: one message a day; never inside quiet hours; never a second
 * copy after a restart (the local date it sent is recorded in an `events` row);
 * the waiting list is READ from E7's one list and never re-asked (no reminder
 * count or reminder time is touched here — that stays E11's rule). The operator
 * digest is a separate, operator-only job.
 *
 * Two settings, and no others: OWNER_MORNING_REPORT_TIME, and
 * DISABLE_OWNER_MORNING_REPORT.
 */

import { queryAll, queryOne, run } from '@/lib/db';
import { v4 as uuidv4 } from 'uuid';
import path from 'path';
import { runtimeConfigPath } from '@/lib/runtime-config';
import { checkPlainMessage, type PlainMessageCheck } from '@/lib/plain-message';
import { listAttention, plainTitle, type AttentionRow } from '@/lib/attention';
import { parseCompletionReport } from '@/lib/completion-report';
import { resolveOpenClawRuntimeRoot } from '@/lib/openclaw/runtime-root';
import { runtimeRegistryEntries } from '@/lib/openclaw/runtime-registry';
import { buildStatePath } from '@/lib/interview/paths';
import {
  DEPARTMENTS,
  GENERAL_DEPARTMENT,
  INTERVIEW_DEPARTMENTS,
  departmentHeadRuntimeId,
  departmentOf,
} from '@/lib/routing/department-groups';
import {
  isQuietHour,
  type FanoutChannel,
} from '@/lib/jobs/trust-engine';
import { notifySession, notifyTelegram, resolveOwnerChatId } from '@/lib/notify';
import { appendTrustMessage } from '@/lib/ceo-chat/store';
import { tenantRegistryIdentities } from '@/lib/auth/tenant-context';
import fs from 'fs';
import type { ChatTransport } from '@/lib/ceo-chat/gateway';
import {
  MAX_RECOMMENDATIONS,
  generateMorningRecommendations,
  type MorningRecommendation,
  type MorningReportFacts,
} from '@/lib/jobs/owner-morning-recommendations';

/** Every 10 minutes: the tick that makes 07:30 exact within ten minutes, and
 *  catches up after a restart later the same morning. */
export const OWNER_MORNING_REPORT_CRON_EXPR = '*/10 * * * *';
export const OWNER_MORNING_REPORT_CRON_TIMEZONE = 'America/New_York';

/** One report per local day, claimed by this `events` type. */
export const MORNING_REPORT_SENT_EVENT = 'owner_morning_report_sent';
/** The one-time naming line (plan section 5.4) is shown once, ever. */
export const MORNING_REPORT_NAMING_EVENT = 'owner_morning_report_naming_shown';
/** The one-time goals ask (ADDENDUM WS18-a(3)) is shown once, ever. */
export const MORNING_REPORT_GOALS_ASKED_EVENT = 'owner_morning_report_goals_asked';

/**
 * DEC8 WS18 (ADDENDUM WS18-a(1)): the naming line only makes sense after the
 * roster conversion has actually happened — the box has ONE head per department
 * to name. Read exactly the way `src/lib/routing/executor-runtime.ts:29` reads
 * it: `rosterModel === "core-v1"` in the box's build state. Unreadable state is
 * unconverted, so an old box is never shown a line it cannot act on.
 */
function coreRosterModel(): boolean {
  try {
    const state = JSON.parse(fs.readFileSync(buildStatePath(), 'utf8')) as { rosterModel?: unknown };
    return state?.rosterModel === 'core-v1';
  } catch {
    return false;
  }
}

/**
 * M2: the marker alone is not proof the claim is true. A box can carry
 * `core-v1` while its registered roster holds some, or even most, heads
 * missing (the operator Mac did exactly that on Dec 8: the report claimed
 * "a leader for each department" with none registered). The claim names
 * every shipped department, so it is only true when the roster this report
 * already reads for head names holds every shipped head id. Unreadable
 * roster is zero heads, so the claim is never made blind.
 */
function everyShippedHeadRegistered(roster: Map<string, string>): boolean {
  const shipped = [...INTERVIEW_DEPARTMENTS].map((d) => departmentHeadRuntimeId(d.id));
  return shipped.every((id) => id !== null && roster.has(id));
}

/**
 * ADDENDUM WS18-a(3), second half: a box interviewed before the goal keys
 * existed has no goals, so the recommendations step answers nothing. Ask for
 * the goals once, the same way the naming line is asked once. Only a box whose
 * interview finished is asked — an un-interviewed box has nothing to report.
 */
function interviewFinishedOnBox(): boolean {
  try {
    const state = JSON.parse(fs.readFileSync(buildStatePath(), 'utf8')) as {
      interviewComplete?: unknown;
      buildCompletedAt?: unknown;
    };
    return state?.interviewComplete === true
      || (typeof state?.buildCompletedAt === 'string' && state.buildCompletedAt.trim() !== '');
  } catch {
    return false;
  }
}

/** The one-time goals ask, in plain words a grade-6 reader can act on. */
const GOALS_ASK_LINE = 'I do not have your goals yet.\nReply with your top goal, in your own words.';

export const MORNING_REPORT_CODE = 'MORNING';
const MAX_CHARS = 1200;
const MAX_DONE = 5;
const MAX_WORKING = 3;
const MAX_WAITING = 3;
const MAX_IDEAS = 3;

export interface OwnerMorningReportResult {
  skippedReason?: string;
  sent: number;
  plainCheck?: PlainMessageCheck;
  text?: string;
  /** ROW-M5: the My AI CEO session the report was written into, or null when
   *  the box has no owner chat session. Every copy is the same report. */
  ceoChatSession?: string | null;
}

/** 07:30 → 450. Unreadable or out-of-range values fall back to 07:30. */
export function resolveReportMinute(raw: string | undefined): number {
  const m = /^(\d{1,2}):(\d{2})$/.exec((raw ?? '').trim());
  if (!m) return 7 * 60 + 30;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(min) || h > 23 || min > 59) return 7 * 60 + 30;
  return h * 60 + min;
}

function zone(): string {
  return (process.env.TRUST_ENGINE_TIMEZONE || 'America/New_York').trim();
}

function localParts(now: Date): { date: string; hour: number; minute: number; weekday: string; monthDay: string } {
  const z = zone();
  const read = (opts: Intl.DateTimeFormatOptions, fallbackZone: string): string => {
    try {
      return new Intl.DateTimeFormat('en-US', { timeZone: z, ...opts }).format(now);
    } catch {
      return new Intl.DateTimeFormat('en-US', { timeZone: fallbackZone, ...opts }).format(now);
    }
  };
  const date = read({ year: 'numeric', month: '2-digit', day: '2-digit' }, 'America/New_York');
  const [month, day, year] = date.split('/');
  const hour = Number(read({ hour: 'numeric', hourCycle: 'h23' }, 'America/New_York'));
  const minute = Number(read({ minute: 'numeric' }, 'America/New_York'));
  return {
    date: `${year}-${month}-${day}`,
    hour: Number.isFinite(hour) ? hour : 0,
    minute: Number.isFinite(minute) ? minute : 0,
    weekday: read({ weekday: 'long' }, 'America/New_York'),
    monthDay: read({ month: 'long', day: 'numeric' }, 'America/New_York'),
  };
}

/** The local date of an instant, so "yesterday" is the client's yesterday. */
function localDateOf(iso: string | null | undefined): string {
  if (!iso) return '';
  const ms = Date.parse(/[zZ]|[+-]\d{2}:?\d{2}$/.test(iso) ? iso : `${iso.replace(' ', 'T')}Z`);
  if (!Number.isFinite(ms)) return '';
  return localParts(new Date(ms)).date;
}

/** Company settings the report reads: name, the owner's goals, the team names. */
interface MorningConfig {
  companyName: string;
  ownerFirstName: string;
  agentNames: Record<string, string> | null;
  ownerGoals: string[];
}

function loadMorningConfig(): MorningConfig {
  let raw: Record<string, unknown> = {};
  try {
    raw = JSON.parse(fs.readFileSync(runtimeConfigPath('company-config.json'), 'utf8')) as Record<string, unknown>;
  } catch {
    raw = {};
  }
  const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '');
  const strings = (v: unknown): string[] =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.values(v as Record<string, unknown>).map(str).filter(Boolean)
      : [];
  const owner = (raw.ownerContext && typeof raw.ownerContext === 'object' ? raw.ownerContext : {}) as Record<string, unknown>;
  const names = raw.agentNames && typeof raw.agentNames === 'object' && !Array.isArray(raw.agentNames)
    ? (raw.agentNames as Record<string, string>)
    : null;
  return {
    companyName: str(raw.companyName) || 'your company',
    ownerFirstName: str(raw.ownerName) || str(raw.ownerFirstName) || str(owner.ownerName),
    agentNames: names && Object.keys(names).length > 0 ? names : null,
    // ADDENDUM WS18-a(3): every goal key the interview writes — the first one
    // alone left owner-morning-recommendations answering nothing.
    ownerGoals: GOAL_KEYS.map((k) => str(owner[k])).filter(Boolean),
  };
}

/** Every goal key the interview writes into `ownerContext`, in reading order. */
const GOAL_KEYS = [
  'priority90Days',
  'salesWin12Months',
  'fiveYearVision',
  'timeDrain',
  'biggestFrustration',
  'whatYouLove',
] as const;

/** A fragment safe for a client message: no path, link or machine token, ten words. */
function safe(raw: string | null | undefined, fallback: string): string {
  return plainTitle(raw ?? '', fallback);
}

function departmentLabel(raw: string | null | undefined): string {
  const dept = safe(raw, 'General');
  return dept.charAt(0).toUpperCase() + dept.slice(1);
}

/**
 * DEC8 WS18 Step 2 — the owner reads the ELEVEN departments, never one of the
 * ~70 specialty names. `tasks.department` stores a specialty (`marketing`,
 * `paid-advertisement`), so both report sections resolve it to its home
 * department first (department-groups.json, the same table the board uses).
 * A client's own department keeps exactly the name it was given.
 */
function homeDepartmentOf(raw: string | null | undefined): { id: string; label: string } {
  const clean = safe(raw, 'General');
  const id = departmentOf(clean);
  if (id === 'custom') return { id: 'custom', label: departmentLabel(clean) };
  if (id === 'general') return { id, label: GENERAL_DEPARTMENT.label };
  const dept = DEPARTMENTS.find((d) => d.id === id);
  return { id, label: dept ? dept.label : departmentLabel(clean) };
}

/**
 * The head's name for a department, read from the box's own roster
 * (`openclaw.json`, the table `/api/departments` also reads) so the owner sees
 * "Head Of Marketing & Growth - Tom" when a name was set, and the plain
 * "Head Of Marketing & Growth" otherwise. Unreadable roster: the fallback.
 */
function rosterHeadNames(): Map<string, string> {
  const names = new Map<string, string>();
  try {
    const config = JSON.parse(
      fs.readFileSync(path.join(resolveOpenClawRuntimeRoot(), 'openclaw.json'), 'utf8'),
    );
    for (const entry of runtimeRegistryEntries(config)) {
      const name = typeof entry.name === 'string' ? entry.name.trim() : '';
      if (name) names.set(entry.id, name);
    }
  } catch {
    /* no readable roster: every department falls back below */
  }
  return names;
}

function headLabelOf(department: { id: string; label: string }, roster: Map<string, string>): string {
  // A client's own department has no shipped runtime id; it keeps the name the
  // owner gave it, exactly as the departments screen does.
  if (department.id === 'custom') return department.label;
  const runtimeId = departmentHeadRuntimeId(department.id);
  const named = runtimeId ? roster.get(runtimeId)?.trim() : '';
  return named || `Head Of ${department.label}`;
}

/** Yesterday's finished cards, grouped by the department (and its head) that did the work. */
interface DoneRow {
  /** The home department id, for grouping. Absent on a caller-built row: group by label. */
  departmentId?: string;
  /** The head's display name exactly as the owner should read it. */
  department: string;
  summary: string;
  where: string | null;
  next: string | null;
}

function doneYesterday(localYesterday: string): DoneRow[] {
  let tasks: Array<{ id: string; title: string; department: string | null; completed_at: string | null }>;
  try {
    tasks = queryAll(
      `SELECT id, title, department, completed_at FROM tasks
        WHERE status = 'done' AND archived_at IS NULL AND completed_at IS NOT NULL
        ORDER BY completed_at DESC LIMIT 200`,
    );
  } catch {
    return [];
  }
  const roster = rosterHeadNames();
  const out: DoneRow[] = [];
  for (const t of tasks) {
    if (localDateOf(t.completed_at) !== localYesterday) continue;
    let message = '';
    try {
      const event = queryOne<{ message: string }>(
        `SELECT message FROM events WHERE type = 'task_completed' AND task_id = ?
          ORDER BY created_at DESC LIMIT 1`,
        [t.id],
      );
      message = event?.message ?? '';
    } catch {
      message = '';
    }
    const report = parseCompletionReport(message);
    const department = homeDepartmentOf(t.department);
    out.push({
      departmentId: department.id,
      department: headLabelOf(department, roster),
      summary: safe(report?.summary ?? t.title, 'One task on your board'),
      where: report?.where ? safe(report.where, '') : null,
      next: report?.next ? safe(report.next, '') : null,
    });
  }
  return out;
}

function attentionScope(): { tenantId: string; companyId: string; sharedHost: boolean } {
  let ids: Array<{ tenantId: string; companyId: string; kind: 'self' | 'client' }> = [];
  try { ids = tenantRegistryIdentities(); } catch { ids = []; }
  const own = ids.find((i) => i.kind === 'self') ?? ids[0];
  return {
    tenantId: own?.tenantId ?? 'self',
    companyId: own?.companyId ?? (process.env.MC_COMPANY_ID || 'default'),
    sharedHost: ids.length > 1,
  };
}

/** E7's one list, READ ONLY. Reading it writes nothing and is not a reminder. */
function waitingRows(): AttentionRow[] {
  try {
    return listAttention(attentionScope()).items;
  } catch {
    return [];
  }
}

function stuckCount(): number {
  try {
    const row = queryOne<{ n: number }>(
      `SELECT COUNT(*) AS n FROM tasks
        WHERE status = 'blocked' AND archived_at IS NULL
          AND COALESCE(block_audience, '') != 'OWNER'
          AND COALESCE(blocked_on_human, '') != 'owner'`,
    );
    return row?.n ?? 0;
  } catch {
    return 0;
  }
}

function workingNow(): Array<{ department: string; title: string }> {
  try {
    const rows = queryAll<{ department: string | null; title: string }>(
      `SELECT department, title FROM tasks
        WHERE status = 'in_progress' AND archived_at IS NULL
        ORDER BY updated_at DESC LIMIT ${MAX_WORKING}`,
    );
    const roster = rosterHeadNames();
    return rows.map((r) => ({
      department: headLabelOf(homeDepartmentOf(r.department), roster),
      title: safe(r.title, 'One task on your board'),
    }));
  } catch {
    return [];
  }
}

export interface ComposeInput {
  config: MorningConfig;
  local: { weekday: string; monthDay: string };
  done: DoneRow[];
  working: Array<{ department: string; title: string }>;
  waiting: AttentionRow[];
  stuck: number;
  namingLine: boolean;
  /** ADDENDUM WS18-a(3): the one-time goals ask for a box with no goals. */
  goalsAsk?: boolean;
  /** CORE-19: already-formatted numbered lines, placed before the action line. */
  recommendationLines?: string[];
}

function recommendationBlock(lines: string[] | undefined): string {
  return lines && lines.length > 0 ? ['IDEAS FROM YOUR CEO', ...lines].join('\n') : '';
}

/** E1's hard limit the line builder must never cross (plain-message.ts). */
const MAX_SENTENCE_WORDS = 15;

/** Cut a fragment to `words` words, so one long head name never breaks a sentence. */
function fitWords(text: string, words: number): string {
  const parts = text.trim().split(/\s+/).filter(Boolean);
  if (parts.length <= words) return text.trim();
  return `${parts.slice(0, words).join(' ')}…`;
}

/**
 * DONE YESTERDAY lines, one per home department: the head's name and the
 * department's count; a department with one finished card keeps its WHERE line.
 * DELEGATION (WS18 Step 2): a department with several cards reads
 * "Head Of Marketing & Growth: 4 done", never four specialty spellings.
 */
function doneLines(done: DoneRow[], limit: number): string[] {
  // Group the producer's rows by home department. A caller-built row carrying
  // no `departmentId` is already the owner's final line and stays its own row.
  const groups = new Map<string, { label: string; rows: DoneRow[] }>();
  const order: Array<{ label: string; rows: DoneRow[] }> = [];
  for (const row of done) {
    if (!row.departmentId) {
      const single = { label: row.department, rows: [row] };
      order.push(single);
      continue;
    }
    const existing = groups.get(row.departmentId);
    if (existing) {
      existing.rows.push(row);
      continue;
    }
    const group = { label: row.department, rows: [row] };
    groups.set(row.departmentId, group);
    order.push(group);
  }
  const shown = order.slice(0, Math.max(limit, 1));
  const lines: string[] = [];
  for (const group of shown) {
    if (group.rows.length > 1) {
      lines.push(`- ${group.label}: ${group.rows.length} done.`);
      continue;
    }
    const row = group.rows[0];
    const find = row.where ? ` Find it: ${row.where.replace(/[.\s]+$/, '')}.` : '';
    const headWords = group.label.split(/\s+/).filter(Boolean).length;
    const summary = fitWords(
      row.summary.replace(/[.\s]+$/, ''),
      Math.max(4, MAX_SENTENCE_WORDS - headWords - 1),
    );
    lines.push(`- ${group.label}: ${summary}.${find}`);
  }
  // A group on screen hides nothing: a multi-card department shows its own
  // count. Only what fell off the end is "more".
  const left = order.slice(shown.length).reduce((n, group) => n + group.rows.length, 0);
  if (left > 0) lines.push(`- And ${left} more on your dashboard.`);
  return lines;
}

/** One plain numbered line per kept recommendation (CORE-19), at most three. */
export function recommendationLinesOf(recs: MorningRecommendation[]): string[] {
  const clean = (t: string) => t.replace(/\s+/g, ' ').trim().replace(/[.\s]+$/, '');
  return recs.slice(0, MAX_RECOMMENDATIONS).map(
    (r, i) => `${i + 1}. ${clean(r.goal)}. ${clean(r.department)}: ${clean(r.firstStep)}.`,
  );
}

/** Adapter: CORE-18's records -> the facts shape CORE-19's step reads. */
export function toRecommendationFacts(input: {
  done: DoneRow[];
  working: Array<{ department: string; title: string }>;
  waiting: AttentionRow[];
  stuck: number;
}): MorningReportFacts {
  return {
    doneYesterday: input.done.map((d) => ({ department: d.department, done: d.summary, where: d.where ?? '' })),
    workingOnNow: input.working.map((w) => `${w.department}: ${w.title}`),
    waitingOnOwner: input.waiting.map((w) => safe(w.title, 'One item')),
    stuckCount: input.stuck,
    ideas: input.done.map((d) => d.next).filter((n): n is string => Boolean(n)),
  };
}

/**
 * The whole message, in the section-10 template. Every sentence stays short and
 * plain so E1's checker passes; a section with nothing in it is left out.
 */
export function composeMorningReport(input: ComposeInput): string {
  const text = composeMorningReportUntruncated(input);
  if (text.length <= MAX_CHARS) return text;
  // Too long: show fewer items (the lists already say "and N more"), so the
  // action line and the code at the end always survive.
  for (const limits of SHRINK_STEPS) {
    const shorter = composeMorningReportUntruncated(input, limits);
    if (shorter.length <= MAX_CHARS) return shorter;
  }
  // Last resort (very long names or recommendations): cut the head, never the tail.
  const tail = `\n\n${ACTION_LINE}\n\nCode: ${MORNING_REPORT_CODE}\n`;
  const head = composeMorningReportUntruncated(input, SHRINK_STEPS[SHRINK_STEPS.length - 1]);
  const cut = head.slice(0, Math.max(0, MAX_CHARS - tail.length)).trimEnd();
  const lastBreak = cut.lastIndexOf('\n');
  return `${lastBreak > 0 ? cut.slice(0, lastBreak).trimEnd() : cut}${tail}`;
}

const ACTION_LINE = 'Best next step: Reply here with the number you want first.';

interface ItemLimits { done: number; working: number; waiting: number; ideas: number }
const FULL_LIMITS: ItemLimits = { done: MAX_DONE, working: MAX_WORKING, waiting: MAX_WAITING, ideas: MAX_IDEAS };
const SHRINK_STEPS: ItemLimits[] = [
  { done: 3, working: 2, waiting: 2, ideas: 2 },
  { done: 2, working: 1, waiting: 1, ideas: 1 },
  { done: 1, working: 1, waiting: 1, ideas: 0 },
  { done: 0, working: 0, waiting: 1, ideas: 0 },
];

/** The same message before the 1200-character cut, so a caller can see whether it fits. */
export function composeMorningReportUntruncated(input: ComposeInput, limits: ItemLimits = FULL_LIMITS): string {
  const { config, local } = input;
  const hello = config.ownerFirstName ? `Good morning, ${safe(config.ownerFirstName, 'there')}.` : 'Good morning.';

  if (input.done.length === 0 && input.working.length === 0 && input.waiting.length === 0 && input.stuck === 0) {
    const quiet = [`${hello} ${safe(config.companyName, 'Your company')} was quiet yesterday.`];
    // Plan section 5.4: the one-time naming line rides the first report even when
    // the day is quiet, and never appears again. It sits before the action line,
    // which E1 requires to be the last line before the code.
    if (input.namingLine) {
      quiet.push('Your team now has a leader for each department.\nWant to name them?\nTell me, like: name Marketing Tom.');
    }
    if (input.goalsAsk) {
      quiet.push(GOALS_ASK_LINE);
    }
    const quietRecs = recommendationBlock(input.recommendationLines);
    if (quietRecs) quiet.push(quietRecs);
    quiet.push('Nothing for you to do.');
    quiet.push(`Code: ${MORNING_REPORT_CODE}`);
    return quiet.join('\n');
  }

  const blocks: string[] = [`${hello} Here is ${safe(config.companyName, 'your company')} for ${local.weekday}, ${local.monthDay}.`];

  if (input.done.length > 0) {
    const lines = doneLines(input.done, limits.done);
    blocks.push([`DONE YESTERDAY (${input.done.length})`, ...lines].join('\n'));
  }

  if (input.working.length > 0) {
    const lines = input.working.slice(0, limits.working).map((w) => `- ${w.department}: ${w.title.replace(/[.\s]+$/, '')}.`);
    const moreWorking = input.working.length - limits.working;
    if (moreWorking > 0) lines.push(`- And ${moreWorking} more on your dashboard.`);
    blocks.push([`WORKING ON NOW (${input.working.length})`, ...lines].join('\n'));
  }

  if (input.waiting.length > 0) {
    const lines = input.waiting.slice(0, limits.waiting).map((item) => {
      const asked = safe(item.title, 'One item').replace(/[.?\s]+$/, '');
      return `- ${asked}? Reply ${item.code} YES.`;
    });
    const moreWaiting = input.waiting.length - limits.waiting;
    if (moreWaiting > 0) lines.push(`- And ${moreWaiting} more on your dashboard.`);
    blocks.push([`WAITING ON YOU (${input.waiting.length})`, ...lines].join('\n'));
  }

  if (input.stuck > 0) {
    blocks.push(`STUCK ON OUR SIDE (${input.stuck})\nWe are on it. Nothing for you to do here.`);
  }

  const ideas = input.done.map((d) => d.next).filter((n): n is string => Boolean(n)).slice(0, limits.ideas);
  if (ideas.length > 0 || (config.ownerGoals.length > 0 && limits.ideas > 0)) {
    const lines = ideas.map((idea, i) => `${i + 1}. ${idea.replace(/[.\s]+$/, '')}.`);
    if (config.ownerGoals.length > 0 && limits.ideas > 0) lines.push(`Your goal: ${safe(config.ownerGoals[0], '').replace(/[.\s]+$/, '')}.`);
    blocks.push(['IDEAS FOR TODAY', ...lines].join('\n'));
  }

  const recs = recommendationBlock(input.recommendationLines);
  if (recs) blocks.push(recs);

  if (input.namingLine) {
    blocks.push(
      'Your team now has a leader for each department.\nWant to name them?\nTell me, like: name Marketing Tom.',
    );
  }

  if (input.goalsAsk) {
    blocks.push(GOALS_ASK_LINE);
  }

  blocks.push(ACTION_LINE);
  blocks.push(`Code: ${MORNING_REPORT_CODE}`);
  return `${blocks.join('\n\n')}\n`;
}

function alreadySentToday(localDate: string): boolean {
  try {
    return Boolean(queryOne(
      `SELECT 1 FROM events WHERE type = ? AND json_extract(metadata, '$.local_date') = ? LIMIT 1`,
      [MORNING_REPORT_SENT_EVENT, localDate],
    ));
  } catch {
    return false;
  }
}

function namingShown(): boolean {
  try {
    return Boolean(queryOne('SELECT 1 FROM events WHERE type = ? LIMIT 1', [MORNING_REPORT_NAMING_EVENT]));
  } catch {
    return false;
  }
}

function goalsAsked(): boolean {
  try {
    return Boolean(queryOne('SELECT 1 FROM events WHERE type = ? LIMIT 1', [MORNING_REPORT_GOALS_ASKED_EVENT]));
  } catch {
    return false;
  }
}

/** Claim the day before the first send; release it if every channel refused. */
function claimDay(localDate: string, text: string): boolean {
  try {
    const res = run(
      `INSERT INTO events (id, type, agent_id, task_id, message, metadata, created_at)
       SELECT ?, ?, NULL, NULL, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM events WHERE type = ? AND json_extract(metadata, '$.local_date') = ?)`,
      [uuidv4(), MORNING_REPORT_SENT_EVENT, text,
        JSON.stringify({ local_date: localDate }), new Date().toISOString(), MORNING_REPORT_SENT_EVENT, localDate],
    );
    return (res.changes ?? 0) > 0;
  } catch {
    return false;
  }
}

function releaseDay(localDate: string): void {
  try {
    run(`DELETE FROM events WHERE type = ? AND json_extract(metadata, '$.local_date') = ?`,
      [MORNING_REPORT_SENT_EVENT, localDate]);
  } catch { /* best-effort: a stuck claim costs one day, never a double message */ }
}

function markNaming(): void {
  try {
    run('INSERT INTO events (id, type, agent_id, task_id, message, created_at) VALUES (?, ?, NULL, NULL, ?, ?)',
      [uuidv4(), MORNING_REPORT_NAMING_EVENT, 'one-time naming line shown', new Date().toISOString()]);
  } catch { /* best-effort: at worst the line shows once more */ }
}

function markGoalsAsked(): void {
  try {
    run('INSERT INTO events (id, type, agent_id, task_id, message, created_at) VALUES (?, ?, NULL, NULL, ?, ?)',
      [uuidv4(), MORNING_REPORT_GOALS_ASKED_EVENT, 'one-time goals ask shown', new Date().toISOString()]);
  } catch { /* best-effort: at worst the ask shows once more */ }
}

/**
 * ADDENDUM WS18-a(4): every owner channel the box records, not one. The chat
 * id is the fan-out's `owner_chat`; a box that also records the owner's own
 * gateway session key gets the same text there too (the fan-out's
 * `task_session` lane). No key on the box means one channel, exactly as today.
 */
function ownerChannels(): FanoutChannel[] {
  const out: FanoutChannel[] = [];
  try {
    const owner = resolveOwnerChatId();
    if (owner) out.push({ channel: 'owner_chat', address: owner });
  } catch { /* no owner chat: the session, if any, still gets it */ }
  try {
    const state = JSON.parse(fs.readFileSync(buildStatePath(), 'utf8')) as { ownerSessionKey?: unknown };
    const key = typeof state?.ownerSessionKey === 'string' ? state.ownerSessionKey.trim() : '';
    if (key && !out.some((c) => c.address === key)) out.push({ channel: 'task_session', address: key });
  } catch { /* unreadable state: chat only */ }
  return out;
}

/**
 * ROW-M5 (order M5: "the CEO reports to the owner in every channel the owner
 * uses"). The second channel the owner actually uses is the My AI CEO surface —
 * the same transcript the owner talks to the CEO in (`ceo_chat_messages`, whose
 * session id the browser keeps in `my-ai-ceo-session-id`). Before this, the
 * report reached Telegram alone: the build-state `ownerSessionKey` lane above
 * is never written by any installer or updater in any of the three repos (it is
 * read here and only a test fixture sets it), so on a live box `sent` was 1.
 *
 * Reads the transcript; invents nothing. The most recent session the OWNER
 * actually wrote in (a `user` row) is the one they are using — older sessions
 * are stale per-browser ids and are deliberately not spammed. No such session,
 * no lane: exactly one channel, as today.
 */
function ownerChatSession(): string | null {
  try {
    const row = queryOne<{ session_id: string }>(
      `SELECT session_id FROM ceo_chat_messages
        WHERE role = 'user'
        GROUP BY session_id
        ORDER BY MAX(created_at) DESC
        LIMIT 1`,
    );
    const id = typeof row?.session_id === 'string' ? row.session_id.trim() : '';
    return id || null;
  } catch {
    return null;
  }
}

/**
 * The job the scheduler ticks. Optional overrides exist for tests only; in
 * production it is called with no arguments and sends to the box's owner chat
 * only (an owner-lane send resolved independently of any task row).
 */
export async function runOwnerMorningReport(opts: {
  now?: Date;
  send?: (target: FanoutChannel, message: string) => boolean;
  /** Tests only: a stand-in CEO transport for the recommendations step. */
  recommendationTransport?: ChatTransport;
  recommendationTimeoutMs?: number;
  /** Tests only: the My AI CEO session the report is also written into;
   *  `null` forces the no-session box. Omitted = read the live transcript. */
  ceoChatSession?: string | null;
} = {}): Promise<OwnerMorningReportResult> {
  if (process.env.DISABLE_OWNER_MORNING_REPORT === '1' || process.env.DISABLE_OWNER_MORNING_REPORT === 'true') {
    return { skippedReason: 'DISABLE_OWNER_MORNING_REPORT set', sent: 0 };
  }
  const now = opts.now ?? new Date();
  const local = localParts(now);
  const reportMinute = resolveReportMinute(process.env.OWNER_MORNING_REPORT_TIME);
  if (local.hour * 60 + local.minute < reportMinute) {
    return { skippedReason: `before report time (${String(Math.floor(reportMinute / 60)).padStart(2, '0')}:${String(reportMinute % 60).padStart(2, '0')})`, sent: 0 };
  }
  if (isQuietHour(now)) return { skippedReason: 'quiet hours', sent: 0 };
  if (alreadySentToday(local.date)) return { skippedReason: 'already sent today', sent: 0 };

  const config = loadMorningConfig();
  const yesterday = localDateOf(new Date(Date.parse(`${local.date}T12:00:00Z`) - 24 * 60 * 60 * 1000).toISOString());
  const done = doneYesterday(yesterday);
  // ADDENDUM WS18-a(1) + M2: a converted box asks once — and only when the
  // roster it reads for head names actually holds every shipped head. A marker
  // with missing heads is the Dec 8 false claim, not a reason to ask for names.
  const namingLine = coreRosterModel() && !config.agentNames && !namingShown()
    && everyShippedHeadRegistered(rosterHeadNames());
  // ADDENDUM WS18-a(3): a finished-interview box with no goal answers is asked
  // for them once, so the recommendations step has a goal to name.
  const goalsAsk = interviewFinishedOnBox() && config.ownerGoals.length === 0 && !goalsAsked();
  const base = {
    config, local: { weekday: local.weekday, monthDay: local.monthDay },
    done, working: workingNow(), waiting: waitingRows(), stuck: stuckCount(), goalsAsk,
  };

  // CORE-19: one CEO call for up to three recommendations. Never throws and
  // never holds the report; empty on any failure.
  let recommendationLines: string[] = [];
  try {
    const recs = await generateMorningRecommendations({
      facts: toRecommendationFacts(base),
      ownerContext: config.ownerGoals.join('; '),
      transport: opts.recommendationTransport,
      timeoutMs: opts.recommendationTimeoutMs,
    });
    recommendationLines = recommendationLinesOf(recs);
  } catch { recommendationLines = []; }

  // The cap is judged BEFORE truncation: composeMorningReport cuts anything
  // over 1200 characters, which would lose the action line, so a block that
  // does not fit whole is dropped instead.
  if (recommendationLines.length > 0
    && composeMorningReportUntruncated({ ...base, namingLine, recommendationLines }).length > MAX_CHARS) {
    recommendationLines = [];
  }
  let text = composeMorningReport({ ...base, namingLine, recommendationLines });
  let plainCheck = checkPlainMessage(text);
  if (recommendationLines.length > 0 && !plainCheck.ok) {
    // The recommendations never push the report over the cap or past the
    // plain-words check: drop them and send the facts-only report.
    text = composeMorningReport({ ...base, namingLine });
    plainCheck = checkPlainMessage(text);
  }
  if (!plainCheck.ok) {
    // The words must be readable: fall back to the quiet-day shape, never drop
    // the report itself. The problems are logged for the operator.
    console.warn(`[cron] owner-morning-report: plain check failed — ${plainCheck.problems.join('; ')}`);
    text = composeMorningReport({ ...base, done: [], working: [], waiting: [], stuck: 0, namingLine: false, goalsAsk: false });
    plainCheck = checkPlainMessage(text);
  }

  if (!claimDay(local.date, text)) return { skippedReason: 'already sent today', sent: 0 };

  const dispatch = opts.send ?? ((t: FanoutChannel, message: string) =>
    t.channel === 'task_session' ? notifySession({ sessionKey: t.address, message }) : notifyTelegram({ chatId: t.address, message }));
  let channels: FanoutChannel[] = [];
  // The owner's report is an OWNER-LANE send (guard-report-back-invariant's
  // negative control): the address is the box-level owner chat, resolved
  // independently of any task row, never a task's requester. Empty when the
  // box has no owner id — then nothing sends, as with any owner-lane sender.
  // ADDENDUM WS18-a(4): every owner channel the box records gets one copy.
  try { channels = ownerChannels(); } catch { channels = []; }

  let sent = 0;
  for (const channel of channels) {
    try { if (dispatch(channel, text)) sent++; } catch { /* one channel refusing never blocks another */ }
  }
  // ROW-M5: the My AI CEO surface is the second channel the owner uses. It is
  // a transcript write, not a transport, so it is its own lane here. It counts
  // as a delivered copy (a box with only this lane must not be "no channel
  // delivered") and never blocks the chat lane.
  const ceoSession = opts.ceoChatSession !== undefined ? opts.ceoChatSession : ownerChatSession();
  if (ceoSession) {
    try { appendTrustMessage(ceoSession, text, 'trust_ack'); sent++; } catch { /* chat lane stands alone */ }
  }
  if (sent === 0) {
    releaseDay(local.date);
    return { skippedReason: 'no channel delivered', sent: 0, plainCheck, text };
  }
  if (namingLine) markNaming();
  if (goalsAsk) markGoalsAsked();
  return { sent, plainCheck, text, ceoChatSession: ceoSession ?? null };
}

// CORE-19's recommendations step lives in its own module so this file (which
// calls notifyTelegram) never also names the tasks column the report-back
// guard (scripts/guard-report-back-invariant.sh) watches. Re-exported so every
// existing import of it from this file keeps working.
export {
  MAX_RECOMMENDATIONS,
  DEFAULT_RECOMMENDATION_TIMEOUT_MS,
  buildRecommendationsPrompt,
  parseRecommendationLines,
  readDismissedTitles,
  saveRecommendation,
  generateMorningRecommendations,
  formatRecommendationBlock,
  runMorningRecommendationsStep,
  type MorningReportFacts,
  type MorningRecommendation,
} from '@/lib/jobs/owner-morning-recommendations';
