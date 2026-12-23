import { runtimeRegistryEntries } from '@/lib/openclaw/runtime-registry';
import * as fs from 'fs';
import * as path from 'path';
import { queryOne, queryAll } from '@/lib/db';
import { resolveOpenClawRuntimeRoot } from '@/lib/openclaw/runtime-root';
import { buildStatePath } from '@/lib/interview/paths';
import { canonicalDeptSlug, expandDeptSlugAliases } from '@/lib/routing/canonical-slug';
import { departmentOf } from '@/lib/routing/department-groups';
import { activeCardSql } from '@/lib/agents/active-card';
import type { Agent } from '@/lib/types';

/**
 * CORE-01 — marker constant. The fleet converter looks for this exact string in
 * the installed Command Center's executor-runtime.ts before it retires anything:
 * no marker on the box, no retire. Do not rename.
 */
export const DEPARTMENT_HEAD_FALLBACK = 'core-v1';

/**
 * CORE-01 — is this box on the core roster?
 *
 * The retire proof requires BOTH halves: this file carries the marker constant
 * (proven by the converter reading this file) AND the box's build state records
 * `rosterModel: "core-v1"`. Only then do the roster-gated lookups and the
 * department-head fallback below apply. A box with no marker behaves exactly as
 * before this change — same lookups, same order, same null.
 */
function coreRosterModel(): boolean {
  // ROW-A24: the converter (`core-company-convert.py`, and build-workforce.py on
  // a new build) writes `rosterModel` into `<openclaw root>/workspace/
  // .workforce-build-state.json`. The interview resolver's workspace
  // (`agents.defaults.workspace`) can be a DIFFERENT folder — on the operator
  // Mac it is `~/clawd`, which carries no build state at all — so reading only
  // `buildStatePath()` left the head fallback permanently off on a converted
  // box. Read both; the marker in either build-state file means "converted".
  const candidates = [
    buildStatePath(),
    path.join(resolveOpenClawRuntimeRoot(), 'workspace', '.workforce-build-state.json'),
  ];
  for (const candidate of candidates) {
    try {
      const state = JSON.parse(fs.readFileSync(candidate, 'utf8')) as { rosterModel?: unknown };
      if (state?.rosterModel === DEPARTMENT_HEAD_FALLBACK) return true;
    } catch { /* try the next candidate */ }
  }
  return false;
}

/** The runtime ids this installation's registry lists, or null when unreadable. */
function registeredRuntimeIds(): Set<string> | null {
  try {
    const configPath = path.join(resolveOpenClawRuntimeRoot(), 'openclaw.json');
    if (fs.statSync(configPath).size > 1024 * 1024) return null;
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return new Set(runtimeRegistryEntries(config).map((entry) => entry.id));
  } catch {
    return null;
  }
}

/**
 * CORE-01 — the department head's runtime id for a workspace, from the
 * workspace's own `department_group` (migration 182/183). General Task is the
 * one exception: its department id is `general` but its head agent has kept the
 * id `dept-general-task` on every box, so it is never moved or renamed.
 * A custom workspace has no department group (the `custom` rule: never
 * force-filed), so it resolves to no head here and keeps its own agent.
 */
function departmentHeadRuntimeId(workspaceId: string | undefined): string | null {
  if (!workspaceId) return null;
  try {
    const ws = queryOne<{ department_group: string | null }>(
      'SELECT department_group FROM workspaces WHERE id = ? LIMIT 1',
      [workspaceId],
    );
    const dept = (ws?.department_group ?? '').trim().toLowerCase();
    if (!dept) return null;
    if (dept === 'general' || dept === 'general-task') return 'dept-general-task';
    return `dept-${dept}`;
  } catch {
    return null;
  }
}

/**
 * WS11 (CC-ROUTE) — the agent row that IS a department's head, for ingredient
 * routing: a task sent to a department is assigned to its head. Two sources,
 * in order: the explicit runtime binding (`agents.openclaw_agent_id` =
 * CORE-01's head id), then the workspace's registered head (`head_agent_id`)
 * on the department-group row, the department's own slug row, or its id row.
 * Returns null on a box that has neither — the caller then leaves the task
 * unpinned and lets today's routing answer, exactly as before.
 *
 * Z08 (B1-B3) — COMPANY SCOPE. Both lookups used to be company-blind, so on a
 * box whose database carries two companies the same runtime name in the OTHER
 * company answered, and `updated_at DESC LIMIT 1` let the newer foreign row
 * win. The scope is now the authenticated task/service context, and nothing is
 * returned unless it can be proven inside that company:
 *   - every join is constrained by `w.company_id` and `w.archived_at IS NULL`;
 *   - two same-rank rows are AMBIGUOUS and return null (a scoped hold), never
 *     a first-row or newest-row pick;
 *   - the runtime binding must also be on this installation's registry, but
 *     only on a core-roster box — the same gate `resolveSpecialistSessionKey`
 *     uses, so an unreadable registry never turns into a false negative here;
 *   - a folded specialty (Video lives inside Creative & Media) resolves its
 *     live home head while the caller keeps the specialty label it recorded;
 *   - an inactive card (`agents.is_active = 0`) is never a head and never makes
 *     a live one ambiguous, and one head named by several workspaces is ONE head.
 */
export interface DepartmentHeadScope {
  /** The company derived from the authenticated task/service context. */
  companyId: string | null | undefined;
}

export interface DepartmentHeadResolution {
  /** The head agent row id inside the scoped company, or null (scoped hold). */
  agentId: string | null;
  companyId: string | null;
  /** The identity addressed (bare department or specialty slug). */
  departmentId: string;
  /** The department whose head answered when `departmentId` is a folded specialty. */
  foldedHome: string | null;
  /** Why no agent answered; null when `agentId` is set. */
  holdReason: string | null;
  /** Set when the hold is two or more live heads, as opposed to no live head. */
  ambiguous?: true;
}

/** The runtime id a department group's head agent carries (CORE-01's rule). */
function headRuntimeIdFor(departmentGroup: string): string {
  return departmentGroup === 'general' || departmentGroup === 'general-task'
    ? 'dept-general-task'
    : `dept-${departmentGroup}`;
}

/**
 * True when this installation's registry PROVABLY lacks `runtimeId` (the agent
 * was retired). An unreadable registry is not proof of absence: a head is a DB
 * assignment, not a dispatch, so the pre-Z08 behaviour (trust the row) stands
 * when the registry cannot be read. Off a core box there is no roster gate.
 */
function runtimeProvablyRetired(runtimeId: string): boolean {
  if (!coreRosterModel()) return false;
  const registry = registeredRuntimeIds();
  return registry !== null && !registry.has(runtimeId);
}

/**
 * One agent row from a company- and workspace-scoped query, or null when the
 * company holds two equally-ranked rows (ambiguous is a hold, never a pick).
 * `agentId` is selected first in the SQL, so one projection serves both ranks.
 */
function uniqueAgentRow(sql: string, params: unknown[]): { agentId: string | null; ambiguous: boolean } {
  const rows = queryAll<{ id: string }>(sql, params);
  if (rows.length === 1) return { agentId: rows[0].id, ambiguous: false };
  return { agentId: null, ambiguous: rows.length > 1 };
}

/**
 * Z08 D5 — a head rank that also carries the agent's runtime id, so a provably
 * retired runtime is a skip for that rank (never an answer). Same ambiguity
 * rule as uniqueAgentRow: one live row answers, two are an explicit hold.
 */
function uniqueHeadRow(sql: string, params: unknown[]): { agentId: string | null; ambiguous: boolean } {
  const rows = queryAll<{ id: string; openclaw_agent_id: string | null }>(sql, params)
    .filter((r) => !r.openclaw_agent_id || !runtimeProvablyRetired(r.openclaw_agent_id));
  if (rows.length === 1) return { agentId: rows[0].id, ambiguous: false };
  return { agentId: null, ambiguous: rows.length > 1 };
}

export function resolveDepartmentHead(
  departmentId: string | null | undefined,
  scope: DepartmentHeadScope,
): DepartmentHeadResolution {
  const dept = (departmentId ?? '').trim().toLowerCase();
  const companyId = (scope?.companyId ?? '').trim() || null;
  const base: DepartmentHeadResolution = {
    agentId: null,
    companyId,
    departmentId: dept,
    foldedHome: null,
    holdReason: null,
  };
  if (!dept) return { ...base, holdReason: 'no_department_addressed' };
  // No company in the authenticated context → nothing can be proven. Never
  // fall back to "the only company in the table": that is the wrong-team pick.
  if (!companyId) return { ...base, holdReason: 'company_context_missing' };

  // A folded specialty (Video, Graphics, …) answers from its live home when the
  // specialty itself has no live team in this company.
  const home = departmentOf(dept);
  const foldedHome = home !== 'custom' && home !== dept ? home : null;

  try {
    const active = activeCardSql('a');
    const binding = (group: string) => {
      const runtimeId = headRuntimeIdFor(group);
      if (runtimeProvablyRetired(runtimeId)) return { agentId: null, ambiguous: false };
      // Live first. `LIMIT 2` on each rank makes a duplicate an explicit hold;
      // the old `updated_at DESC LIMIT 1` is what let a newer foreign row win.
      const live = uniqueAgentRow(
        `SELECT a.id FROM agents a JOIN workspaces w ON w.id = a.workspace_id
          WHERE lower(a.openclaw_agent_id) = ? AND a.status != 'offline' AND ${active}
            AND w.company_id = ? AND w.archived_at IS NULL
          ORDER BY a.id LIMIT 2`,
        [runtimeId, companyId],
      );
      if (live.agentId || live.ambiguous) return live;
      // Z08 (B2/B3) — a disabled runtime is never the head, at either rank. The
      // pre-Z08 query demoted an offline row but still answered with it as a
      // last resort, which dispatches work to an agent that will not run it.
      // A hold is visible on the card; a silent dispatch is not.
      return { agentId: null, ambiguous: false };
    };

    const byHeadRanked = (group: string) => {
      // The department-group row outranks a slug/id row; within one rank two
      // different heads are ambiguous. A protected live custom team in this
      // company keeps its own head because it shares the same scope.
      // Why LIMIT 3: a retired head filtered out after the SQL still leaves room
      // for one live row to answer — LIMIT 2 could window it out entirely.
      // ponytail: post-SQL filter instead of registry-aware SQL; swap if ranks grow.
      // The head card may sit in another workspace (a folded specialty names the
      // consolidated department's card); it must be a live one of this company.
      const headedBy = `SELECT DISTINCT a.id, a.openclaw_agent_id FROM workspaces w
          JOIN agents a ON a.id = w.head_agent_id AND a.status != 'offline' AND ${active}
          JOIN workspaces aw ON aw.id = a.workspace_id AND aw.archived_at IS NULL AND aw.company_id = w.company_id
          WHERE w.archived_at IS NULL AND w.company_id = ?`;
      const groupRow = uniqueHeadRow(
        `${headedBy} AND lower(w.department_group) = ? ORDER BY a.id LIMIT 3`,
        [companyId, group],
      );
      if (groupRow.agentId || groupRow.ambiguous) return groupRow;
      return uniqueHeadRow(
        `${headedBy} AND (lower(w.slug) = ? OR lower(w.id) = ?) ORDER BY a.id LIMIT 3`,
        [companyId, group, group],
      );
    };

    // B3 order: the addressed identity's own live team first, then its home.
    const addressed = [dept, ...(foldedHome ? [foldedHome] : [])];
    for (const group of addressed) {
      const bound = binding(group);
      if (bound.agentId) return { ...base, foldedHome, agentId: bound.agentId };
      const headed = byHeadRanked(group);
      if (headed.agentId) return { ...base, foldedHome, agentId: headed.agentId };
      if (bound.ambiguous || headed.ambiguous) {
        return {
          ...base,
          foldedHome,
          ambiguous: true,
          holdReason:
            `more than one live head answers '${group}' inside company '${companyId}'; ` +
            'held for an explicit owner assignment rather than picking one',
        };
      }
    }
    // A fold that has no live home either remains a hold — never an unpinned card.
    return {
      ...base,
      foldedHome,
      holdReason: foldedHome
        ? `no live head for '${dept}' or its home '${foldedHome}' inside company '${companyId}'`
        : `no live head for '${dept}' inside company '${companyId}'`,
    };
  } catch {
    return { ...base, foldedHome, holdReason: `head lookup failed inside company '${companyId}'` };
  }
}

/**
 * WS11 — the head's agent id, scoped. Kept as the narrow accessor so existing
 * callers read one string; `resolveDepartmentHead` is the object contract that
 * Z12 (preview) and Z22 (runtime source) consume.
 */
export function departmentHeadAgentId(
  departmentId: string | null | undefined,
  scope: DepartmentHeadScope,
): string | null {
  return resolveDepartmentHead(departmentId, scope).agentId;
}

/**
 * LOG DEDUPE — one "no runtime dir" warning per distinct miss per window.
 *
 * This resolver is called on the drop-path of a sweep that runs every two
 * minutes, once per in-flight task. When a task's department has no runtime dir
 * on the box the miss is PERMANENT: nothing about it changes between ticks, and
 * every tick logged the same sentence again. One box logged it 7,788 times for a
 * SINGLE task that had never produced an execution. That volume does not make
 * the condition more visible; it buries every other line in the error log, which
 * is where a real fault has to be legible.
 *
 * The condition still warns — it is a real misconfiguration — but at most once
 * per (caller, slug, agent) per RESOLVE_WARN_INTERVAL_MS. The key deliberately
 * includes the agent id so a SECOND task hitting the same missing runtime is
 * still reported rather than hidden behind the first, and the caller `context`
 * so a dispatch miss is never swallowed by an earlier watcher miss.
 *
 * In-process rather than durable on purpose: there is no artifact here, only a
 * log line, so a restart re-logging once is correct — the operator reading a
 * fresh log should see the condition. This mirrors the triad-hold dedupe in
 * task-dispatcher.ts, which uses a durable `events` row only because that row is
 * itself the audit record. Nothing here needs to outlive the process.
 */
const RESOLVE_WARN_INTERVAL_MS = Math.max(
  0,
  parseInt(process.env.RESOLVE_WARN_INTERVAL_MS || String(6 * 60 * 60 * 1000), 10),
);
const lastResolveWarnAt = new Map<string, number>();

/** True when this exact miss has not been warned about inside the window. */
function shouldWarnResolveMiss(key: string): boolean {
  const now = Date.now();
  const last = lastResolveWarnAt.get(key);
  if (last !== undefined && now - last < RESOLVE_WARN_INTERVAL_MS) return false;
  lastResolveWarnAt.set(key, now);
  // The map is keyed by (context, slug, agent) and a box has a bounded number of
  // each, so it cannot grow without limit. The sweep drops entries that have
  // aged out anyway, which keeps it small on a long-lived process.
  if (lastResolveWarnAt.size > 512) {
    for (const [k, t] of lastResolveWarnAt) if (now - t >= RESOLVE_WARN_INTERVAL_MS) lastResolveWarnAt.delete(k);
  }
  return true;
}

/** Test seam: clear the dedupe window so a test can observe the warn again. */
export function resetResolveWarnDedupe(): void { lastResolveWarnAt.clear(); }

export function resolveSpecialistSessionKey(
  agent: Agent,
  openclawSessionId: string,
  workspaceId: string | undefined,
  context: string,
  allowCeoExecution = false,
): string | null {
  // P1-5 FIX — no hardcoded operator home. Was `process.env.HOME ?? <hardcoded operator
  // absolute path>`: on a box where HOME is unset (PM2/systemd/container contexts), a
  // CLIENT box silently resolved the OPERATOR's own home path. Mirrors
  // src/lib/context-pack.ts agentsRoot() / src/lib/platform.ts detectPlatform(): VPS
  // Docker keeps the `/data/.openclaw` persistent-volume marker; any home-relative
  // fallback goes through `os.homedir()`.
  let AGENTS_ROOT: string;
  try { AGENTS_ROOT = path.join(resolveOpenClawRuntimeRoot(), 'agents'); }
  catch { return null; }

  // CORE-01: on a core-roster box every folder lookup below ALSO requires the
  // runtime to be on the roster. A retired agent's folder is kept on disk on
  // purpose, so folder-exists alone would keep dispatching to an agent that is
  // gone. Off a core-roster box `roster` is null and every check is skipped —
  // byte-for-byte today's behaviour.
  const core = coreRosterModel();
  const registry = core ? registeredRuntimeIds() : null;
  /**
   * Folder found is not enough on a core box: the runtime must also be on the
   * roster. A core box whose registry cannot be read denies every folder
   * lookup (held as today's no_specialist_runtime) rather than risk sending
   * work to a retired agent. Off a core box this is always false.
   */
  const skipNotOnRoster = (runtimeId: string): boolean =>
    core && (registry === null || !registry.has(runtimeId));

  // A runtime binding must exist in this installation's registry and on disk.
  // Never infer `main` from an absent specialist runtime or an agent's name.
  // The card this workspace names as its head may sit in the consolidated
  // department's workspace: its own binding counts, within one company.
  const binding = queryOne<{openclaw_agent_id: string | null}>(
    `SELECT a.openclaw_agent_id FROM agents a WHERE a.id=? AND (a.workspace_id=? OR EXISTS (
       SELECT 1 FROM workspaces w JOIN workspaces aw ON aw.id=a.workspace_id
        WHERE w.id=? AND w.head_agent_id=a.id AND aw.company_id=w.company_id))`,
    [agent.id, workspaceId ?? null, workspaceId ?? null]);
  if (binding?.openclaw_agent_id) {
    const runtimeId = binding.openclaw_agent_id;
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(runtimeId) || (runtimeId === 'main' && !allowCeoExecution)) return null;
    try {
      const configPath = path.join(resolveOpenClawRuntimeRoot(), 'openclaw.json');
      if (fs.statSync(configPath).size > 1024 * 1024) return null;
      const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
      if (runtimeRegistryEntries(config).some(entry => entry.id === runtimeId)
        && fs.statSync(path.join(AGENTS_ROOT, runtimeId)).isDirectory()) {
        return `agent:${runtimeId}:${openclawSessionId}`;
      }
    } catch { /* An invalid explicit binding must not target another runtime. */ }
    return null;
  }

  // Attempt 1: lookup workspace slug from DB.
  if (workspaceId) {
    try {
      const ws = queryOne<{ slug: string }>(
        'SELECT slug FROM workspaces WHERE id = ? LIMIT 1',
        [workspaceId],
      );
      if (ws?.slug && ws.slug.toLowerCase() !== 'main') {
        const candidateSlug = ws.slug.toLowerCase();
        // Check BOTH the bare slug dir AND the dept- prefixed dir.
        // On live boxes the runtime dirs are dept-funnels / dept-web-development
        // (bare ones do NOT exist), so we must probe the dept- prefix first.
        const deptPrefixedSlug = `dept-${candidateSlug}`;
        const deptPrefixedDir = path.join(AGENTS_ROOT, deptPrefixedSlug);
        const bareDir = path.join(AGENTS_ROOT, candidateSlug);
        if (fs.existsSync(deptPrefixedDir) && !skipNotOnRoster(deptPrefixedSlug)) {
          const key = `agent:${deptPrefixedSlug}:${openclawSessionId}`;
          console.log(`[${context}] resolveSpecialistSessionKey: workspace slug "${candidateSlug}" → dept-prefixed runtime found → key ${key}`);
          return key;
        }
        if (fs.existsSync(bareDir) && !skipNotOnRoster(candidateSlug)) {
          const key = `agent:${candidateSlug}:${openclawSessionId}`;
          console.log(`[${context}] resolveSpecialistSessionKey: workspace slug "${candidateSlug}" → bare runtime found → key ${key}`);
          return key;
        }
        // Attempt 1b — ALIAS-AWARE runtime resolution, BOTH directions.
        //
        // Two sub-cases, both closed by probing every RAW spelling that
        // canonicalizes to the same department (expandDeptSlugAliases — the
        // documented inverse of canonicalDeptSlug):
        //   (a) legacy/aliased slug → CANONICAL runtime. A workspace slug
        //       like `ceo` or `webdev` has its runtime dir under the
        //       canonical name (`master-orchestrator`, `web-development`).
        //   (b) an ALREADY-canonical slug → a LEGACY-ALIAS runtime still on
        //       disk. A workspace slug that IS the canonical name (e.g.
        //       `billing-finance`) can have its runtime dir provisioned
        //       under a shorter legacy alias (`dept-billing`) instead of the
        //       canonical dir.
        // BUG (fixed here): the old guard (`canonicalSlug !== candidateSlug`)
        // skipped this WHOLE block whenever the slug was already canonical —
        // exactly sub-case (b) — so a canonical-slug workspace could NEVER
        // find an alias-named runtime dir even when one existed on disk (a
        // box with workspace `billing-finance` and runtime dir `dept-billing`
        // could never dispatch, despite the runtime existing — resolution
        // only ever ran alias → canonical, never canonical → alias). Probing
        // every alias closes both directions with the same code path.
        const canonicalSlug = canonicalDeptSlug(candidateSlug);
        if (canonicalSlug) {
          const aliasSlugs = expandDeptSlugAliases(candidateSlug).filter(
            (s) => !s.startsWith('dept-') && s !== candidateSlug,
          );
          for (const alias of aliasSlugs) {
            const aliasDeptDir = path.join(AGENTS_ROOT, `dept-${alias}`);
            const aliasBareDir = path.join(AGENTS_ROOT, alias);
            if (fs.existsSync(aliasDeptDir) && !skipNotOnRoster(`dept-${alias}`)) {
              const key = `agent:dept-${alias}:${openclawSessionId}`;
              console.log(`[${context}] resolveSpecialistSessionKey: slug "${candidateSlug}" (canonical "${canonicalSlug}") → alias "${alias}" → dept-prefixed runtime → key ${key}`);
              return key;
            }
            if (fs.existsSync(aliasBareDir) && !skipNotOnRoster(alias)) {
              const key = `agent:${alias}:${openclawSessionId}`;
              console.log(`[${context}] resolveSpecialistSessionKey: slug "${candidateSlug}" (canonical "${canonicalSlug}") → alias "${alias}" → bare runtime → key ${key}`);
              return key;
            }
          }
        }
        if (shouldWarnResolveMiss(`${context}|${candidateSlug}|${agent.id}`)) {
          console.warn(`[${context}] resolveSpecialistSessionKey: workspace slug "${candidateSlug}" (canonical "${canonicalSlug}") has no runtime dir at ${deptPrefixedDir} or ${bareDir} — trying agent role slug. Further identical misses are suppressed for ${Math.round(RESOLVE_WARN_INTERVAL_MS / 3600000)}h.`);
        }
      }
    } catch (err) {
      console.warn(`[${context}] resolveSpecialistSessionKey: workspace lookup failed (non-fatal):`, (err as Error).message);
    }
  }

  // Attempt 2: derive a slug from the agent's role field (e.g. "Presentations Lead" → "dept-presentations").
  if (agent.role) {
    const roleSlug = `dept-${agent.role.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '')}`;
    const runtimeDir = path.join(AGENTS_ROOT, roleSlug);
    if (fs.existsSync(runtimeDir) && !skipNotOnRoster(roleSlug)) {
      const key = `agent:${roleSlug}:${openclawSessionId}`;
      console.log(`[${context}] resolveSpecialistSessionKey: role slug "${roleSlug}" → runtime found → key ${key}`);
      return key;
    }
  }

  // Attempt 3: try agent name slug directly (e.g. agent named "dept-presentations").
  const nameSlug = agent.name.toLowerCase().replace(/\s+/g, '-').replace(/[^a-z0-9-]/g, '');
  if (nameSlug && nameSlug !== 'main') {
    const runtimeDir = path.join(AGENTS_ROOT, nameSlug);
    if (fs.existsSync(runtimeDir) && !skipNotOnRoster(nameSlug)) {
      const key = `agent:${nameSlug}:${openclawSessionId}`;
      console.log(`[${context}] resolveSpecialistSessionKey: name slug "${nameSlug}" → runtime found → key ${key}`);
      return key;
    }
  }

  // CORE-01: DEPARTMENT-HEAD FALLBACK. After the specialty lookups and before
  // giving up, resolve the workspace's own `department_group` to its head
  // (`dept-<department>`; General is `dept-general-task`). A custom workspace
  // has no group and is never force-filed, so it finds no head here and is
  // held exactly as before. Same roster rule as every other folder lookup.
  if (core) {
    const headId = departmentHeadRuntimeId(workspaceId);
    if (headId && fs.existsSync(path.join(AGENTS_ROOT, headId)) && !skipNotOnRoster(headId)) {
      const key = `agent:${headId}:${openclawSessionId}`;
      console.log(`[${context}] resolveSpecialistSessionKey: no specialty runtime → department head "${headId}" (${DEPARTMENT_HEAD_FALLBACK}) → key ${key}`);
      return key;
    }
  }

  // RESOLVER-DISPATCH FIX (Gap E): NO per-department runtime resolved.
  //
  // The legacy behavior silently returned `agent:main:<id>` — the CEO/Stefanie
  // orchestrator, whose prompt FORBIDS building. That key re-ingests the task
  // into the loop-gate, burns turns, and produces ZERO artifacts; worse, the
  // silent fallback HIDES the misroute (the card looks dispatched but nothing
  // is built). We refuse the agent:main fallback and return null so the caller
  // can emit a loud, queryable 'routed but not dispatched' signal and HOLD the
  // task (visible) instead of feeding the loop. This changes the loop-gate's
  // VISIBILITY/AVOIDANCE only — not the loop-gate behavior itself.
  console.error(
    `[${context}] resolveSpecialistSessionKey: NO specialist runtime for agent "${agent.name}" ` +
    `(workspace_id=${workspaceId ?? 'none'}, role=${agent.role ?? 'none'}). ` +
    `REFUSING silent agent:main fallback — task will be held as 'routed but not dispatched'. ` +
    `Add ~/.openclaw/agents/<dept-slug>/ to wire this department.`,
  );
  return null;
}

