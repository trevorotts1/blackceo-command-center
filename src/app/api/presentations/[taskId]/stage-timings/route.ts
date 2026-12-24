/**
 * GET /api/presentations/[taskId]/stage-timings — FIX 53 (MASTER Part 8,
 * [R5A §E, §H6]) — per-task stage-timing history.
 *
 * The POST side (/api/presentations/stage-timings) lands the engine's
 * phase_exit / run_summary rows from working/telemetry/stage-timings.jsonl
 * into presentation_stage_timings. This GET is the READ half of the fix: it
 * answers "what did this deck run actually cost in wall time?" for ONE task
 * id, so the stepper and the parent card can show non-null per-phase
 * elapsed_s and the run's total wall.
 *
 * Task→run resolution (the rows are keyed by run_id; a task id is not):
 *   1. rows whose task_id column equals the requested task (the ingest route
 *      stamps task_id when the caller supplies it — FIX 53's linkage), and
 *   2. rows whose run_id appears as a CHILD of this task: the deck engine
 *      posts every phase card with parent_task_id = <deck parent id> and its
 *      Session: provenance is the run id, so the child set's session key IS
 *      the run id (WI-15b), and
 *   3. rows whose run_id equals the requested task's own external session —
 *      the parent ingest stores the run id in requester_session_key/
 *      external provenance when the producer supplies one.
 *
 * Whatever path resolves, the response is company-scoped exactly like
 * /api/presentations/children and /api/presentations/[taskId]/phases: a task
 * outside the box's active company scope is 404, never "exists but not
 * yours" (boardWhereClause convention).
 *
 * Query surface:
 *   ?limit=N   max rows per event kind (default 200, cap 1000)
 *   ?event=phase_exit|run_summary   filter to one event kind
 */

import { NextRequest, NextResponse } from 'next/server';
import fs from 'fs';
import path from 'path';
import { getDb } from '@/lib/db';
import { resolveActiveCompanyId } from '@/lib/company';
import { boardWhereClause } from '@/lib/workspaces/board-query';
import { getRunBinding, withinApprovedRoots } from '@/lib/presentation-run-bindings';
import { operatorPresentationRunDir } from '@/lib/presentation-run-roots';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

/** Per-run child session resolution: children carry `Session: <run id>`. */
function childSessionKeys(db: ReturnType<typeof getDb>, taskId: string): string[] {
  // WI-15b child cards: the engine posts each phase card through ingest with
  // external_session_id = run id, and createTaskCore embeds the provenance
  // ("Session: <run id>") into the task's event/description text. The child
  // row's requester_session_key is the durable place the session key lands
  // when the producer supplies one (normalizeRequesterSessionKey passes a
  // bare run id through unchanged). Fall back to the provenance text marker
  // for rows predating the session-key stamp.
  const fromColumn = (
    db
      .prepare(
        `SELECT DISTINCT requester_session_key FROM tasks
          WHERE parent_task_id = ? AND requester_session_key IS NOT NULL`,
      )
      .all(taskId) as Array<{ requester_session_key: string | null }>
  )
    .map((r) => r.requester_session_key)
    .filter((v): v is string => !!v);

  // Text-marker arm: pull the `Session: <id>` token out of the child rows'
  // description (createTaskCore embeds the ingest provenance line there).
  // Bounded by parent_task_id so the scan is per-run.
  const markers: string[] = [];
  const childTexts = (
    db
      .prepare(
        `SELECT description FROM tasks
          WHERE parent_task_id = ? AND description IS NOT NULL LIMIT 100`,
      )
      .all(taskId) as Array<{ description: string | null }>
  ).filter((c) => !!c.description);
  for (const child of childTexts) {
    const match = /Session: ([^\n\r]+)/.exec(child.description ?? '');
    if (match) markers.push(match[1].trim());
  }

  return Array.from(new Set([...fromColumn, ...markers]));
}

function stageTimingsColumns(db: ReturnType<typeof getDb>): Set<string> {
  return new Set(
    (db.prepare('PRAGMA table_info(presentation_stage_timings)').all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );
}

// ── U30 — the lane card: one card per run, read straight from the run folder ──
// The lane contract (RUN/CONTRACT.md, U43) says what the run folder holds:
// RUN.json, units.json, decisions.jsonl and one delivery/<lane>-receipt.json per
// finished lane. The card reads the same files the runner writes, so the
// numbers it shows are the ledger's own (units.json is rebuilt from ledger.jsonl
// by the runner). Every read here is fail-soft: a missing or malformed file
// leaves the card exactly as it was, never a 500 on the existing route.

/** The folders the lane contract lets a unit write into. */
const LANE_FILE_FOLDERS = new Set([
  'plan', 'copy', 'prompts', 'renders', 'checks', 'speech', 'audio', 'clips', 'pages', 'extras', 'delivery',
]);

// unit_api.BARS — the first part of a unit's name -> the progress bar it counts
// toward, in the order the contract's table shows the bars. A unit whose first
// part is not here (copy_check, powerpoint, voice, page, receipt, …) adds no bar.
const BAR_BY_PREFIX: Record<string, string> = {
  copy: 'Copy',
  prompt: 'Prompts',
  picture: 'Pictures',
  script: 'Speech',
  clip: 'Video',
  install: 'Pages',
  workbook: 'Workbook',
  infographic: 'Infographic',
  email: 'Emails',
  motion: 'Moving graphics',
};
const BAR_ORDER = [
  'Copy', 'Prompts', 'Pictures', 'Speech', 'Video', 'Pages', 'Workbook', 'Infographic', 'Emails', 'Moving graphics',
];

interface LaneBar { label: string; done: number; total: number }
interface LaneChoice { key: string; label: string; image: string | null; image_url: string | null; recommended: boolean }
interface LaneDecision {
  id: string;
  unit: string;
  question: string;
  choices: LaneChoice[];
  recommended: string | null;
  opened_at: string | null;
}
interface LaneFile { what: string; file: string; bytes: number | null; href: string }
interface LaneCard {
  run: string | null;
  title: string | null;
  state: string | null;
  bars: LaneBar[];
  decisions: LaneDecision[];
  files: LaneFile[];
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function asString(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

function readJsonFile(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** The run folder bound to this task, or null (old-engine runs have none). */
function resolveLaneRunDir(taskId: string): string | null {
  try {
    const binding = getRunBinding(taskId);
    if (binding) {
      const declared = binding.run_root.replace(/^~/, process.env.HOME || '');
      const contained = withinApprovedRoots(declared);
      if (contained.ok && contained.resolved && fs.existsSync(path.join(contained.resolved, 'RUN.json'))) {
        return contained.resolved;
      }
    }
  } catch { /* binding table absent: fall through to the operator run dir */ }
  try {
    // Same no-binding fallback as getTaskEngineView: the one operator run-dir
    // definition, recognised by the new runner's RUN.json marker.
    const operatorDir = operatorPresentationRunDir(taskId);
    if (fs.existsSync(path.join(operatorDir, 'RUN.json'))) return operatorDir;
  } catch { /* no operator run dir: nothing to show */ }
  return null;
}

/** The contract's bars rule, word for word from unit_api.bars. */
function computeBars(units: Record<string, unknown>): LaneBar[] {
  const counts = new Map<string, LaneBar>();
  for (const label of BAR_ORDER) counts.set(label, { label, done: 0, total: 0 });
  for (const [name, raw] of Object.entries(units)) {
    const label = BAR_BY_PREFIX[name.split('/')[0]];
    const rec = asRecord(raw);
    if (!label || !rec) continue;
    const bar = counts.get(label);
    if (!bar) continue;
    bar.total += 1;
    if (rec.state === 'done') bar.done += 1;
  }
  return BAR_ORDER.map((label) => counts.get(label)!).filter((bar) => bar.total > 0);
}

/** A run-folder-relative path inside one of the contract's file folders, or null. */
function safeRunRelative(rel: string): string | null {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > 1024) return null;
  if (rel.startsWith('/') || rel.includes('\\') || rel.includes('\0')) return null;
  const parts = rel.split('/');
  if (parts.length < 2) return null;
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return null;
  }
  if (!LANE_FILE_FOLDERS.has(parts[0])) return null;
  return parts.join('/');
}

/** The real file on disk for a run-folder-relative path, or null (traversal-safe). */
function resolveRunFile(runDir: string, rel: string): { real: string; bytes: number } | null {
  const normalized = safeRunRelative(rel);
  if (!normalized) return null;
  try {
    const rootReal = fs.realpathSync(runDir);
    const candidate = path.resolve(rootReal, ...normalized.split('/'));
    if (!candidate.startsWith(rootReal + path.sep)) return null;
    const real = fs.realpathSync(candidate);
    if (!real.startsWith(rootReal + path.sep)) return null;
    // A symlink must not escape its allowed folder either.
    const inside = path.relative(rootReal, real).split(path.sep);
    if (inside.length < 2 || !LANE_FILE_FOLDERS.has(inside[0])) return null;
    const stat = fs.statSync(real);
    if (!stat.isFile()) return null;
    return { real, bytes: stat.size };
  } catch {
    return null;
  }
}

function laneFileHref(taskId: string, rel: string): string {
  return `/api/presentations/${encodeURIComponent(taskId)}/stage-timings?file=${encodeURIComponent(rel)}`;
}

interface DecisionRecord { [key: string]: unknown; id: string; unit: string; state: string }

function readDecisionLines(runDir: string): { last: Map<string, DecisionRecord>; raw: string } {
  const file = path.join(runDir, 'decisions.jsonl');
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return { last: new Map(), raw: '' };
  }
  const last = new Map<string, DecisionRecord>();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue; // a torn or malformed line is skipped, never a 500
    }
    const rec = asRecord(parsed);
    const id = rec ? asString(rec.id) : null;
    const unit = rec ? asString(rec.unit) : null;
    const state = rec ? asString(rec.state) : null;
    if (!rec || !id || !unit || !state) continue;
    // The last line for the same id and unit counts (contract).
    last.set(`${id}\u0000${unit}`, { ...rec, id, unit, state });
  }
  return { last, raw };
}

function laneDecisions(runDir: string, taskId: string, last: Map<string, DecisionRecord>): LaneDecision[] {
  const out: LaneDecision[] = [];
  for (const rec of last.values()) {
    if (rec.state !== 'open') continue;
    const choicesRaw = Array.isArray(rec.choices) ? rec.choices : [];
    const choices: LaneChoice[] = [];
    for (const c of choicesRaw) {
      const cr = asRecord(c);
      const key = cr ? asString(cr.key) : null;
      const label = cr ? asString(cr.label) : null;
      if (!cr || !key || !label) continue;
      const imageRel = typeof cr.image === 'string' && cr.image ? safeRunRelative(cr.image) : null;
      const resolvedImage = imageRel ? resolveRunFile(runDir, imageRel) : null;
      choices.push({
        key,
        label,
        image: resolvedImage ? imageRel : null,
        image_url: resolvedImage && imageRel ? laneFileHref(taskId, imageRel) : null,
        recommended: cr.recommended === true,
      });
    }
    out.push({
      id: rec.id,
      unit: rec.unit,
      question: asString(rec.question) ?? '',
      choices,
      recommended: asString(rec.recommended),
      opened_at: asString(rec.opened_at),
    });
  }
  return out;
}

function laneFiles(runDir: string, taskId: string): LaneFile[] {
  const dir = path.join(runDir, 'delivery');
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('-receipt.json')).sort();
  } catch {
    return [];
  }
  const out: LaneFile[] = [];
  const seen = new Set<string>();
  for (const name of names) {
    const receipt = asRecord(readJsonFile(path.join(dir, name)));
    if (!receipt || !Array.isArray(receipt.files)) continue;
    for (const f of receipt.files) {
      const fr = asRecord(f);
      const rel = fr ? safeRunRelative(typeof fr.file === 'string' ? fr.file : '') : null;
      if (!fr || !rel || seen.has(rel)) continue;
      const resolved = resolveRunFile(runDir, rel);
      if (!resolved) continue; // a receipt naming a file that is not on disk is not a link
      seen.add(rel);
      const what = asString(fr.what);
      out.push({
        what: what ?? 'File',
        file: rel,
        bytes: typeof fr.bytes === 'number' && Number.isFinite(fr.bytes) ? fr.bytes : resolved.bytes,
        href: laneFileHref(taskId, rel),
      });
    }
  }
  return out;
}

function buildLaneCard(taskId: string): LaneCard | null {
  const runDir = resolveLaneRunDir(taskId);
  if (!runDir) return null;
  const runJson = asRecord(readJsonFile(path.join(runDir, 'RUN.json'))) ?? {};
  const unitsJson = asRecord(readJsonFile(path.join(runDir, 'units.json')));
  const units = unitsJson ? asRecord(unitsJson.units) ?? {} : {};
  const { last } = readDecisionLines(runDir);
  return {
    run: asString(runJson.run),
    title: asString(runJson.title),
    state: asString(runJson.state),
    bars: computeBars(units),
    decisions: laneDecisions(runDir, taskId, last),
    files: laneFiles(runDir, taskId),
  };
}

const RUN_FILE_MIME: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', svg: 'image/svg+xml',
  pdf: 'application/pdf', mp4: 'video/mp4', mp3: 'audio/mpeg', wav: 'audio/wav',
  html: 'text/html', htm: 'text/html', txt: 'text/plain', md: 'text/markdown', json: 'application/json', csv: 'text/csv',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  zip: 'application/zip',
};

/** GET /api/presentations/[taskId]/stage-timings?file=<run-relative> — one finished file. */
function serveRunFile(taskId: string, rel: string): NextResponse {
  if (!safeRunRelative(rel)) {
    return NextResponse.json({ error: 'Invalid file' }, { status: 400 });
  }
  const runDir = resolveLaneRunDir(taskId);
  if (!runDir) return NextResponse.json({ error: 'File not found' }, { status: 404 });
  const resolved = resolveRunFile(runDir, rel);
  if (!resolved) return NextResponse.json({ error: 'File not found' }, { status: 404 });
  let buf: Buffer;
  try {
    buf = fs.readFileSync(resolved.real);
  } catch {
    return NextResponse.json({ error: 'File not found' }, { status: 404 });
  }
  const filename = path.basename(resolved.real);
  const ext = path.extname(filename).replace(/^\./, '').toLowerCase();
  const mime = RUN_FILE_MIME[ext] ?? 'application/octet-stream';
  const inline = mime.startsWith('image/') || mime.startsWith('audio/') || mime.startsWith('video/')
    || mime.startsWith('text/') || mime === 'application/pdf';
  const headers: Record<string, string> = {
    'Content-Type': mime,
    'Content-Length': String(buf.length),
    'Cache-Control': 'no-store',
  };
  if (!inline) headers['Content-Disposition'] = `attachment; filename="${filename.replace(/["\\\r\n]/g, '_')}"`;
  return new NextResponse(buf as unknown as BodyInit, { status: 200, headers });
}

/** The task exists AND is readable in the caller's company scope (the route's convention). */
function taskInScope(db: ReturnType<typeof getDb>, taskId: string): boolean {
  const activeCompanyId = resolveActiveCompanyId(db);
  const scope = boardWhereClause(activeCompanyId);
  const scopedWorkspaceIds = (
    db.prepare(`SELECT w.id FROM workspaces w ${scope.sql}`).all(...scope.params) as { id: string }[]
  ).map((w) => w.id);
  const scopeIdList = scopedWorkspaceIds.length > 0 ? scopedWorkspaceIds : ['__no_workspace__'];
  const scopePlaceholders = scopeIdList.map(() => '?').join(',');
  const task = db
    .prepare(
      `SELECT id FROM tasks
        WHERE id = ? AND (workspace_id IS NULL OR workspace_id IN (${scopePlaceholders}))`,
    )
    .get(taskId, ...scopeIdList) as { id: string } | undefined;
  return !!task;
}

export async function GET(request: NextRequest, props: { params: Promise<{ taskId: string }> }) {
  const params = await props.params;
  try {
    const { taskId } = params;
    const db = getDb();

    // ── Company scope (boardWhereClause convention, mirrors children/phases) ──
    if (!taskInScope(db, taskId)) {
      return NextResponse.json({ error: 'Task not found' }, { status: 404 });
    }

    const url = new URL(request.url);

    // U30 — a finished file (or a decision picture) for the lane card, served
    // from this task's bound run folder only. Same scope gate as the read.
    const runFile = url.searchParams.get('file');
    if (runFile !== null) {
      try {
        return serveRunFile(taskId, runFile);
      } catch {
        return NextResponse.json({ error: 'File not found' }, { status: 404 });
      }
    }

    // Query knobs (defensive parse — bad input degrades to defaults, not 500).
    const eventFilter = url.searchParams.get('event');
    const event = eventFilter === 'phase_exit' || eventFilter === 'run_summary' ? eventFilter : null;
    const limitRaw = Number.parseInt(url.searchParams.get('limit') ?? '', 10);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 1000) : 200;

    // ── Resolve the run_ids that belong to this task ─────────────────────────
    const columns = stageTimingsColumns(db);
    const hasTaskIdColumn = columns.has('task_id');
    // PRES-037 — expose the producer event identity + ACK state + timing
    // split when the box carries migration 141. Cooperative: absent columns
    // simply omit the fields (undefined), never 500.
    const hasEventKeys = columns.has('event_id') && columns.has('attempt_id')
      && columns.has('sequence') && columns.has('event_hash');
    const hasSplit = columns.has('provider_s') && columns.has('queue_s') && columns.has('qc_s');
    const hasAcks = (() => {
      try {
        return (
          db.prepare(`SELECT count(*) AS n FROM sqlite_master WHERE type='table' AND name='presentation_stage_acks'`).get() as { n: number }
        ).n > 0;
      } catch {
        return false;
      }
    })();
    const runIds = new Set<string>();
    const directRows: Record<string, unknown>[] = [];

    if (columns.size > 0) {
      // Arm 1: rows stamped with this task id directly (FIX 53 linkage).
      if (hasTaskIdColumn) {
        const direct = db
          .prepare(
            `SELECT * FROM presentation_stage_timings WHERE task_id = ? ORDER BY created_at ASC`,
          )
          .all(taskId) as Record<string, unknown>[];
        directRows.push(...direct);
        for (const row of direct) {
          if (typeof row.run_id === 'string' && row.run_id) runIds.add(row.run_id);
        }
      }

      // Arm 2: run ids proven via this task's children (WI-15b session keys).
      for (const runId of childSessionKeys(db, taskId)) {
        if (runId) runIds.add(runId);
      }

      // Arm 3: the task's own session key IS a run id (parent-card ingest).
      const ownSession = db
        .prepare('SELECT requester_session_key FROM tasks WHERE id = ?')
        .get(taskId) as { requester_session_key: string | null } | undefined;
      if (ownSession?.requester_session_key) {
        runIds.add(ownSession.requester_session_key);
      }
    }

    const runIdList = Array.from(runIds);
    const runPlaceholders = runIdList.map(() => '?').join(',');
    const eventSql = event ? 'event = ?' : "event IN ('phase_exit','run_summary')";
    const eventParams: string[] = event ? [event] : [];

    const byRun =
      runIdList.length > 0
        ? (
            db
              .prepare(
                `SELECT * FROM presentation_stage_timings
                  WHERE ${eventSql} AND run_id IN (${runPlaceholders})
                  ORDER BY created_at ASC LIMIT ?`,
              )
              .all(...eventParams, ...runIdList, limit) as Record<string, unknown>[]
          )
        : [];

    const rows = [...directRows, ...byRun]
      .filter((row) => (event ? row.event === event : true))
      // Dedupe: arm 1 and the byRun query can both surface the same row.
      .filter(
        (row, i, arr) => arr.findIndex((r) => r.id === row.id) === i,
      )
      .slice(0, limit);

    // PRES-037 — per-event ACK state + timing split for the CURRENT
    // execution. ack: accepted (first write) / duplicate (idempotent replay)
    // / pending (legacy row with no key — no ACK was ever written, producer
    // outbox treats it as unacknowledged, NOT as failed). Out-of-order rows
    // from older runs are present in `rows` (audit trail) but excluded from
    // `current_execution` + totals, which key off the task's registered run.
    let registeredRun: string | null = null;
    try {
      const t = db.prepare('SELECT requester_session_key FROM tasks WHERE id = ?').get(taskId) as { requester_session_key: string | null } | undefined;
      registeredRun = t?.requester_session_key ?? null;
    } catch { /* pre-migration box */ }
    const ackOf = (r: Record<string, unknown>): string => {
      if (!hasAcks || typeof r.event_id !== 'string' || !r.event_id) return 'pending';
      try {
        const activeId = resolveActiveCompanyId(db) ?? '';
        const ack = db
          .prepare(`SELECT status FROM presentation_stage_acks WHERE company_id = ? AND run_id = ? AND event_id = ?`)
          .get(activeId, r.run_id as string, r.event_id) as { status: string } | undefined;
        return ack?.status ?? 'pending';
      } catch {
        return 'pending';
      }
    };
    const currentRows = registeredRun ? rows.filter((r) => r.run_id === registeredRun) : rows;

    // ── Shape the per-task summary the stepper/card consume ─────────────────
    const phaseRows = currentRows.filter((r) => r.event === 'phase_exit');
    const summaryRows = rows.filter((r) => r.event === 'run_summary');
    const totalWallS = summaryRows.reduce(
      (max, r) => Math.max(max, typeof r.total_wall_s === 'number' ? r.total_wall_s : 0),
      0,
    );
    const totalDurationS = phaseRows.reduce(
      (sum, r) => sum + (typeof r.duration_s === 'number' ? r.duration_s : 0),
      0,
    );
    const errorClasses = Array.from(
      new Set(
        phaseRows
          .map((r) => r.error_class)
          .filter((v): v is string => typeof v === 'string' && v.length > 0),
      ),
    );

    // PRES-037 — current_execution + per-row ack/split are ADDITIVE: every
    // pre-existing key keeps its exact meaning AND its exact scope (full
    // history — counts/totals/rows are UNCHANGED so fix53 proofs hold).
    // current_execution is the new current-run view; ack/split fields are
    // undefined on pre-migration boxes (cooperative degrade, never null-guard
    // branches in old consumers).
    const splitOf = (r: Record<string, unknown>): Record<string, number> | undefined => {
      if (!hasSplit) return undefined;
      const out: Record<string, number> = {};
      for (const k of ['provider_s', 'queue_s', 'qc_s'] as const) {
        if (typeof r[k] === 'number' && Number.isFinite(r[k])) out[k] = r[k] as number;
      }
      return out;
    };
    // U30 — the lane card (additive): one bar per lane with the ledger's own
    // numbers, the open decisions with their buttons, and the finished files.
    // Fail-soft: an unreadable run folder never breaks the existing timings read.
    let laneCard: LaneCard | null = null;
    try {
      laneCard = buildLaneCard(taskId);
    } catch {
      laneCard = null;
    }
    return NextResponse.json({
      task_id: taskId,
      run_ids: runIdList,
      lane_card: laneCard,
      counts: { phase_exits: phaseRows.length, run_summaries: summaryRows.length },
      totals: { wall_s: totalWallS || null, duration_s: totalDurationS || null },
      error_classes: errorClasses,
      current_execution: registeredRun
        ? {
            run_id: registeredRun,
            phase_exits: phaseRows.length,
            duration_s: totalDurationS || null,
            wall_s: totalWallS || null,
          }
        : null,
      rows: rows.map((r) => ({
        id: r.id,
        run_id: r.run_id,
        event: r.event,
        phase_id: r.phase_id,
        wave: r.wave,
        model_used: r.model_used,
        started_at: r.started_at,
        ended_at: r.ended_at,
        duration_s: r.duration_s,
        status: r.status,
        return_code: r.return_code,
        error_class: r.error_class,
        total_wall_s: r.total_wall_s,
        phase_count: r.phase_count,
        slowest_3: r.slowest_3,
        created_at: r.created_at,
        ...(hasEventKeys
          ? {
              event_id: (r.event_id as string | null) ?? null,
              attempt_id: (r.attempt_id as string | null) ?? null,
              sequence: (r.sequence as number | null) ?? null,
              ack: ackOf(r),
            }
          : {}),
        ...(splitOf(r) ? { timing_split: splitOf(r) } : {}),
      })),
    });
  } catch (error) {
    console.error('[FIX53] GET /api/presentations/[taskId]/stage-timings error:', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
