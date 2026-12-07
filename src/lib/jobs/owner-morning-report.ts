/**
 * The owner's morning report (CORE-18, plan section 10; requirement 10).
 *
 * Once a day, at OWNER_MORNING_REPORT_TIME (default 07:30) in the client's own
 * time zone (TRUST_ENGINE_TIMEZONE, the zone quiet hours already use), send the
 * owner ONE plain message: what the company did yesterday, what is going on now,
 * what waits on the owner, what is stuck on our side, and the team's ideas.
 *
 * The facts are built from the Command Center's own records with NO model call,
 * so the report still goes out when a model is down. CORE-19 adds the CEO's up
 * to three recommendations on top of these same facts.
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
import { runtimeConfigPath } from '@/lib/runtime-config';
import { checkPlainMessage, type PlainMessageCheck } from '@/lib/plain-message';
import { listAttention, plainTitle, type AttentionRow } from '@/lib/attention';
import { parseCompletionReport } from '@/lib/completion-report';
import {
  isQuietHour,
  type FanoutChannel,
} from '@/lib/jobs/trust-engine';
import { notifySession, notifyTelegram, resolveOwnerChatId } from '@/lib/notify';
import { tenantRegistryIdentities } from '@/lib/auth/tenant-context';
import fs from 'fs';
import { randomUUID } from 'crypto';
import { forwardToAgent, type ChatTransport } from '@/lib/ceo-chat/gateway';

/** Every 10 minutes: the tick that makes 07:30 exact within ten minutes, and
 *  catches up after a restart later the same morning. */
export const OWNER_MORNING_REPORT_CRON_EXPR = '*/10 * * * *';
export const OWNER_MORNING_REPORT_CRON_TIMEZONE = 'America/New_York';

/** One report per local day, claimed by this `events` type. */
export const MORNING_REPORT_SENT_EVENT = 'owner_morning_report_sent';
/** The one-time naming line (plan section 5.4) is shown once, ever. */
export const MORNING_REPORT_NAMING_EVENT = 'owner_morning_report_naming_shown';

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
    ownerGoals: [str(owner.priority90Days), str(owner.priority_90_days)].filter(Boolean).slice(0, 1),
  };
}

/** A fragment safe for a client message: no path, link or machine token, ten words. */
function safe(raw: string | null | undefined, fallback: string): string {
  return plainTitle(raw ?? '', fallback);
}

function departmentLabel(raw: string | null | undefined): string {
  const dept = safe(raw, 'General');
  return dept.charAt(0).toUpperCase() + dept.slice(1);
}

/** Yesterday's finished cards, with CORE-16's WHERE and NEXT lines when present. */
interface DoneRow {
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
    out.push({
      department: departmentLabel(t.department),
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
    return queryAll<{ department: string | null; title: string }>(
      `SELECT department, title FROM tasks
        WHERE status = 'in_progress' AND archived_at IS NULL
        ORDER BY updated_at DESC LIMIT ${MAX_WORKING}`,
    ).map((r) => ({ department: departmentLabel(r.department), title: safe(r.title, 'One task on your board') }));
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
}

/**
 * The whole message, in the section-10 template. Every sentence stays short and
 * plain so E1's checker passes; a section with nothing in it is left out.
 */
export function composeMorningReport(input: ComposeInput): string {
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
    quiet.push('Nothing for you to do.');
    quiet.push(`Code: ${MORNING_REPORT_CODE}`);
    return quiet.join('\n');
  }

  const blocks: string[] = [`${hello} Here is ${safe(config.companyName, 'your company')} for ${local.weekday}, ${local.monthDay}.`];

  if (input.done.length > 0) {
    const lines = input.done.slice(0, MAX_DONE).map((d) => {
      const find = d.where ? ` Find it: ${d.where.replace(/[.\s]+$/, '')}.` : '';
      return `- ${d.department}: ${d.summary.replace(/[.\s]+$/, '')}.${find}`;
    });
    const more = input.done.length - MAX_DONE;
    if (more > 0) lines.push(`- And ${more} more on your dashboard.`);
    blocks.push([`DONE YESTERDAY (${input.done.length})`, ...lines].join('\n'));
  }

  if (input.working.length > 0) {
    const lines = input.working.map((w) => `- ${w.department}: ${w.title.replace(/[.\s]+$/, '')}.`);
    blocks.push([`WORKING ON NOW (${input.working.length})`, ...lines].join('\n'));
  }

  if (input.waiting.length > 0) {
    const lines = input.waiting.slice(0, MAX_WAITING).map((item) => {
      const asked = safe(item.title, 'One item').replace(/[.?\s]+$/, '');
      return `- ${asked}? Reply ${item.code} YES.`;
    });
    blocks.push([`WAITING ON YOU (${input.waiting.length})`, ...lines].join('\n'));
  }

  if (input.stuck > 0) {
    blocks.push(`STUCK ON OUR SIDE (${input.stuck})\nWe are on it. Nothing for you to do here.`);
  }

  const ideas = input.done.map((d) => d.next).filter((n): n is string => Boolean(n)).slice(0, MAX_IDEAS);
  if (ideas.length > 0 || config.ownerGoals.length > 0) {
    const lines = ideas.map((idea, i) => `${i + 1}. ${idea.replace(/[.\s]+$/, '')}.`);
    if (config.ownerGoals.length > 0) lines.push(`Your goal: ${safe(config.ownerGoals[0], '').replace(/[.\s]+$/, '')}.`);
    blocks.push(['IDEAS FOR TODAY', ...lines].join('\n'));
  }

  if (input.namingLine) {
    blocks.push(
      'Your team now has a leader for each department.\nWant to name them?\nTell me, like: name Marketing Tom.',
    );
  }

  blocks.push('Best next step: Reply here with the number you want first.');
  blocks.push(`Code: ${MORNING_REPORT_CODE}`);
  const text = `${blocks.join('\n\n')}\n`;
  return text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS - 22).trimEnd()}\n\nCode: ${MORNING_REPORT_CODE}\n` : text;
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

/** Claim the day before the first send; release it if every channel refused. */
function claimDay(localDate: string, text: string): boolean {
  try {
    const res = run(
      `INSERT INTO events (id, type, agent_id, task_id, message, metadata, created_at)
       SELECT ?, ?, NULL, NULL, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM events WHERE type = ? AND json_extract(metadata, '$.local_date') = ?)`,
      [uuidv4(), MORNING_REPORT_SENT_EVENT, text.slice(0, 200),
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

/**
 * The job the scheduler ticks. Optional overrides exist for tests only; in
 * production it is called with no arguments and sends through the same fan-out
 * address resolution E3 uses (owner chat and the owner's session).
 */
export async function runOwnerMorningReport(opts: {
  now?: Date;
  send?: (target: FanoutChannel, message: string) => boolean;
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
  const namingLine = !config.agentNames && !namingShown();
  const base = {
    config, local: { weekday: local.weekday, monthDay: local.monthDay },
    done, working: workingNow(), waiting: waitingRows(), stuck: stuckCount(),
  };

  let text = composeMorningReport({ ...base, namingLine });
  let plainCheck = checkPlainMessage(text);
  if (!plainCheck.ok) {
    // The words must be readable: fall back to the quiet-day shape, never drop
    // the report itself. The problems are logged for the operator.
    console.warn(`[cron] owner-morning-report: plain check failed — ${plainCheck.problems.join('; ')}`);
    text = composeMorningReport({ ...base, done: [], working: [], waiting: [], stuck: 0, namingLine: false });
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
  try {
    const owner = resolveOwnerChatId();
    if (owner) channels = [{ channel: 'owner_chat', address: owner }];
  } catch { channels = []; }

  let sent = 0;
  for (const channel of channels) {
    try { if (dispatch(channel, text)) sent++; } catch { /* one channel refusing never blocks another */ }
  }
  if (sent === 0) {
    releaseDay(local.date);
    return { skippedReason: 'no channel delivered', sent: 0, plainCheck, text };
  }
  if (namingLine) markNaming();
  return { sent, plainCheck, text };
}

// ── CORE-19: the CEO's up-to-three recommendations step (joined from main) ──
export interface MorningReportFacts {
  /** Tasks finished yesterday: what was done and where the owner finds it. */
  doneYesterday: { department: string; done: string; where: string }[];
  /** Work in progress right now. */
  workingOnNow: string[];
  /** E7's "waiting on you" list — read only, never counted as a reminder. */
  waitingOnOwner: string[];
  /** Our side's stuck count; the report says "we are on it". */
  stuckCount: number;
  /** Yesterday's NEXT lines. */
  ideas: string[];
}

export interface MorningRecommendation {
  /** The owner's goal, in the owner's words. */
  goal: string;
  /** The department that would do it. */
  department: string;
  /** The first concrete step. */
  firstStep: string;
  /** One of the existing `recommendations` categories. */
  category: 'do-more' | 'stop' | 'watch' | 'try';
}

export const MAX_RECOMMENDATIONS = 3;
export const DEFAULT_RECOMMENDATION_TIMEOUT_MS = 20_000;
const CATEGORIES = ['do-more', 'stop', 'watch', 'try'] as const;

/* ---------------------------- prompt + parser (pure) ---------------------------- */

export function buildRecommendationsPrompt(
  facts: MorningReportFacts,
  ownerContext: string | null | undefined,
): string {
  const goals = (ownerContext ?? '').trim().slice(0, 2_000);
  const list = (items: string[]) => (items.length ? items.map((i) => `- ${i}`).join('\n') : '- none');
  const done = facts.doneYesterday.length
    ? facts.doneYesterday.map((d) => `- [${d.department}] ${d.done}`).join('\n')
    : '- none';
  return [
    'Here is what the company did and is doing, and what the owner wants to achieve.',
    `OWNER GOALS: ${goals || '(none given)'}`,
    `DONE YESTERDAY:\n${done}`,
    `WORKING ON NOW:\n${list(facts.workingOnNow)}`,
    `IDEAS FROM YESTERDAY:\n${list(facts.ideas)}`,
    '',
    `Give at most ${MAX_RECOMMENDATIONS} recommendations that move the owner toward those goals.`,
    'One per line, exactly this shape, and nothing else:',
    "1. goal: <the goal, in the owner's words> | department: <department> | first step: <one concrete first step>",
    'A recommendation that cannot name the goal, the department and the first step must not be written.',
  ].join('\n');
}

const LINE = /^\s*\d+[.)]\s*goal:\s*(.+?)\s*\|\s*department:\s*(.+?)\s*\|\s*first step:\s*(.+?)\s*$/i;

/** Keep only complete lines (goal + department + first step), at most three. */
export function parseRecommendationLines(text: string): MorningRecommendation[] {
  const out: MorningRecommendation[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = LINE.exec(line);
    if (!m) continue;
    const rec: MorningRecommendation = {
      goal: m[1].trim(),
      department: m[2].trim(),
      firstStep: m[3].trim(),
      category: 'try',
    };
    if (!rec.goal || !rec.department || !rec.firstStep) continue;
    out.push(rec);
    if (out.length >= MAX_RECOMMENDATIONS) break;
  }
  return out;
}

/* ------------------------- the existing `recommendations` table ------------------------- */

function normalizeTitle(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Titles the owner said no to. Read only. */
export function readDismissedTitles(): Set<string> {
  const rows = queryAll<{ title: string }>(
    `SELECT title FROM recommendations WHERE status = 'dismissed'`,
  );
  return new Set(rows.map((r) => normalizeTitle(r.title)));
}

/** Save one recommendation so a later "no" can be honored. */
export function saveRecommendation(rec: MorningRecommendation): string {
  const id = randomUUID();
  const category = (CATEGORIES as readonly string[]).includes(rec.category) ? rec.category : 'try';
  run(
    `INSERT INTO recommendations (id, department_id, category, title, description, status)
     VALUES (?, ?, ?, ?, ?, 'pending')`,
    [id, rec.department, category, rec.goal, rec.firstStep],
  );
  return id;
}

/* ------------------------------- the one CEO call ------------------------------- */

/** Collect tokens under a hard deadline. Null on timeout, error or gateway down. */
async function askOnce(
  transport: ChatTransport,
  prompt: string,
  timeoutMs: number,
): Promise<string | null> {
  const stream = transport.forward({
    sessionId: 'owner-morning-report',
    content: prompt,
    metadata: { requester_channel: 'ceo-chat', requester_chat_id: 'owner-morning-report' },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`recommendations timeout after ${timeoutMs}ms`)), timeoutMs);
  });
  let text = '';
  try {
    for (;;) {
      const step = await Promise.race([stream.next(), deadline]);
      if (step.done) return text;
      const chunk = step.value;
      if (chunk.type === 'token') text += chunk.text;
      else if (chunk.type === 'error' || chunk.type === 'gateway_down') return null;
      else if (chunk.type === 'done') return text;
    }
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
    // Close without awaiting: a stand-in stream parked on its own timer must
    // never hold the step (or the report) past the deadline.
    const closing = stream.return?.(undefined) as Promise<unknown> | undefined;
    closing?.catch(() => {
      // Closing must never mask the step's own result.
    });
  }
}

/**
 * Ask the CEO once; return kept, de-duplicated, not-dismissed recommendations
 * (saved unless `persist: false`). Never throws — failure returns [].
 */
export async function generateMorningRecommendations(input: {
  facts: MorningReportFacts;
  ownerContext: string | null | undefined;
  /** Stand-in for tests; defaults to the live on-box gateway. */
  transport?: ChatTransport;
  timeoutMs?: number;
  persist?: boolean;
}): Promise<MorningRecommendation[]> {
  // No goals means no recommendation can name one — skip the model call.
  if (!(input.ownerContext ?? '').trim()) return [];
  const transport: ChatTransport = input.transport ?? {
    probe: async () => ({ up: true }),
    forward: (req) => forwardToAgent(req),
  };
  const text = await askOnce(
    transport,
    buildRecommendationsPrompt(input.facts, input.ownerContext),
    input.timeoutMs ?? DEFAULT_RECOMMENDATION_TIMEOUT_MS,
  );
  if (!text) return [];
  let dismissed = new Set<string>();
  try {
    dismissed = readDismissedTitles();
  } catch {
    // An unreadable table drops nothing; the report still goes out.
  }
  const kept = parseRecommendationLines(text).filter((r) => !dismissed.has(normalizeTitle(r.goal)));
  if (input.persist !== false) {
    for (const rec of kept) {
      try {
        saveRecommendation(rec);
      } catch {
        // A save failure must not withhold the recommendation or the report.
      }
    }
  }
  return kept;
}

/** The numbered block; empty string when there is nothing to show. */
export function formatRecommendationBlock(recs: MorningRecommendation[]): string {
  if (recs.length === 0) return '';
  return [
    'Ideas for you:',
    ...recs.map((r, i) => `${i + 1}. ${r.goal} — ${r.department}: ${r.firstStep}`),
  ].join('\n');
}

/**
 * The step CORE-18's job calls: one CEO call, then ONE send carrying the facts
 * and, when any survived, the numbered block. On failure the body is the
 * facts-only body, unchanged.
 */
export async function runMorningRecommendationsStep(input: {
  facts: MorningReportFacts;
  ownerContext: string | null | undefined;
  /** CORE-18's facts-only body. */
  composeBody: (facts: MorningReportFacts) => string;
  /** CORE-18's E3 send. */
  send: (body: string) => void | Promise<void>;
  transport?: ChatTransport;
  timeoutMs?: number;
  persist?: boolean;
}): Promise<{ sent: boolean; recommendations: MorningRecommendation[] }> {
  const recommendations = await generateMorningRecommendations({
    facts: input.facts,
    ownerContext: input.ownerContext,
    transport: input.transport,
    timeoutMs: input.timeoutMs,
    persist: input.persist,
  });
  const block = formatRecommendationBlock(recommendations);
  const body = block ? `${input.composeBody(input.facts)}\n\n${block}` : input.composeBody(input.facts);
  await input.send(body);
  return { sent: true, recommendations };
}
