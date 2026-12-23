/**
 * WS22-d — the agent table matches the real roster (status rows A4, A6, F6).
 *
 * PROOF (lane copy of the live database — the Command Center's own
 * DATABASE_PATH — migration 187, measured 2026-12-08 6:30 PM Eastern):
 *   414 `agents` rows for 70 registered OpenClaw agents.
 *     specialist dept-*        67   one per WORKSPACE, not per gateway agent
 *     specialist other          5
 *     head-agent-*             62   one per workspace (ensureWorkspaceHeadAgents)
 *     qc-agent-*               63   one per workspace (migration 060 / 065 seed)
 *     research-agent-*         63   one per workspace
 *     da-agent-*               63   one per workspace
 *     healer (hex id)          44   written 2026-12-06 by a Skill-23 pass
 *     deep-research (hex id)   44   same pass, SAME ROLE as research-agent-*
 *     blank role_type           3
 *   is_master = 1:            0    (the main agent has no CC row at all)
 *   "Head Of ..." (cap O):    0
 *   "Head of ..." (small o):  6    dept-app-development, dept-crm, dept-paid-advertisement,
 *                                  dept-social-media, dept-engineering, dept-web-development
 *   51 ids exist in BOTH the table and the registry; 363 rows name no registered
 *   agent; 19 registered agents have no row.
 *
 * THE WRITERS (pinned for the ticket):
 *   src/lib/db/migrations.ts:2551      migration 060 -> qc-agent-<ws>
 *   src/lib/db/migrations.ts:9441      seedTrioForWorkspaces -> qc/research/da-agent-<ws>
 *   src/lib/db/migrations.ts:9763      ensureWorkspaceHeadAgents -> head-agent-<ws> (until v8.0.45; creates no card now)
 *   src/lib/openclaw/agent-sync.ts:259 gateway upsert (one row per agents.list entry)
 *   src/app/api/departments/route.ts:253 one head per created department
 * WHY 414: the CC mints a trio + a head per WORKSPACE (63 workspaces -> 251 rows)
 * and the registry holds 70 agents; the two sets only partly overlap. Nothing ever
 * retires the row of an agent the runtime stopped running, and nothing guarantees a
 * single master row — hence "414 for 70" and "0 of 414 marked master".
 *
 * THE RULE HERE — one active row per registered agent:
 *   A row is ACTIVE when its own id (or its explicit `openclaw_agent_id`) is an id
 *   the runtime registers. Any other row is marked INACTIVE. Never deleted and
 *   never renamed from a client's choice.
 *
 * WHEN ONE REGISTERED AGENT HAS SEVERAL CARDS, one stays. Best first:
 *   1. a card of the client's company that heads a live workspace of that
 *      company. Between two of those: the one heading the workspace whose slug is
 *      the agent's own (`dept-<slug>`), then the one already active, then table order;
 *   2. any other card in a live workspace of the client's company;
 *   3. a card of company `default`, or with no workspace;
 *   4. a card in an archived workspace, or in a company set aside as `_archived...`
 *      (its workspaces can still have `archived_at` empty).
 *   A box whose only company is `default` keeps the older rule: a live
 *   workspace's head first, then table order.
 *
 *   Before the other cards are switched off, in the same transaction:
 *   - every workspace with no `archived_at`, in any company, that names one of
 *     them as its head is pointed at the card that stays. The onboarding proof
 *     counts exactly those: each needs an active head on a live agent, and one
 *     card heading several workspaces is fine;
 *   - their open tasks move to the card that stays (see `moveOpenTasks`).
 *   If either step fails, nothing changes and no card is switched off.
 *
 *   A registered agent with NO row gets one, because otherwise the board cannot
 *   show it and — on this Mac — the CEO (`main`) has no row to carry
 *   `is_master = 1` at all. The row is minted from the registry's own id and
 *   name, so it is a sync of what the runtime runs, not an invention.
 *
 *   `agents.status` cannot carry this marker: its CHECK admits only
 *   ('standby','working','busy','degraded','offline') and 'offline' is a real
 *   dispatch state — marking 363 rows offline would change dispatch behaviour.
 *   Migration 189 adds the additive `agents.is_active` column (default 1).
 */

import type Database from 'better-sqlite3';
import { isSentinelCompanyId } from '@/lib/db/branding-seed';
import { canonicalDeptSlug } from '@/lib/routing/canonical-slug';
import { departmentGroupForWorkspaceRow } from '@/lib/routing/departments.config';
import groupsFile from '@/lib/routing/department-groups.json';

export interface RegistryEntry {
  id: string;
  name?: string | null;
  identity?: { name?: string | null } | null;
}

export interface ReconcileResult {
  /** Rows flipped to is_active = 0 because no registered agent claims them. */
  markedInactive: number;
  /** Active cards with no registered agent that nothing proves ours; left as they are and reported. */
  unknownOriginCards: string[];
  /** Rows brought back to is_active = 1 because a registered agent claims them. */
  reactivated: number;
  /** Open tasks moved from a card being switched off to the card that stays. */
  movedTasks: number;
  /** The one row now carrying is_master = 1 (null when the CEO has no CC row). */
  masterRowId: string | null;
  /** Head rows whose name was brought to the runtime's "Head Of ..." spelling. */
  renamedHeads: number;
  /** Registered agents this table had NO row for, and got one (never a delete). */
  created: number;
  /** Registered agents still with no row (the insert failed; see the log). */
  missingRegistered: string[];
  /** Total rows after the pass (deletes: none). */
  total: number;
  /** Rows with is_active = 1 after the pass. */
  active: number;
}

/** The registry id of the gateway's CEO agent, when it names one. */
export function mainRegistryId(entries: readonly RegistryEntry[]): string | null {
  const ids = new Set(entries.map((e) => e.id));
  for (const candidate of ['main', 'master-orchestrator', 'main-agent']) {
    if (ids.has(candidate)) return candidate;
  }
  return null;
}

/** The name the runtime gives an entry, or null. */
export function registryName(entry: RegistryEntry): string | null {
  const n = entry.identity?.name ?? entry.name;
  return typeof n === 'string' && n.trim() ? n.trim() : null;
}

/** "Head of App Development" -> "Head Of App Development" (status row A6). */
export function canonicalHeadName(name: string): string {
  return name.replace(/^Head of /, 'Head Of ');
}

/**
 * The registered id this row IS, or null.
 *
 * Exact only: the row's own id, or its explicit `openclaw_agent_id`. There is
 * deliberately no fuzzy/proxy matching — a `head-agent-<ws>` row is NOT the
 * registered `dept-<ws>` agent, and treating it as one would leave four active
 * rows for a single registered agent (the "414 for 70" defect this unit fixes).
 */
export function registeredIdForRow(
  row: { id: string; openclaw_agent_id?: string | null },
  registered: ReadonlySet<string>,
): string | null {
  if (registered.has(row.id)) return row.id;
  if (row.openclaw_agent_id && registered.has(row.openclaw_agent_id)) return row.openclaw_agent_id;
  return null;
}

const SEED_ID = /^(head-agent|qc-agent|research-agent|da-agent|dept)-/;
const SEED_EXACT_IDS = new Set(['podcast-editor', 'podcast-producer', 'show-notes-writer']);
const SEED_ROLE_TYPES = new Set(['healer', 'deep-research']);
/** The 16-hex head the departments route mints (randomBytes(8)). */
const MINTED_HEAD_ID = /^[0-9a-f]{16}$/;

/** A row the shipped seeders wrote (never a client's own agent). */
function isCoreSeedRow(row: { id: string; role_type?: string | null }): boolean {
  return SEED_ID.test(row.id) || SEED_EXACT_IDS.has(row.id) || SEED_ROLE_TYPES.has(row.role_type ?? '');
}

function isShippedSeedRow(row: { id: string; role?: string | null; role_type?: string | null }): boolean {
  if (isCoreSeedRow(row)) return true;
  return MINTED_HEAD_ID.test(row.id) && /Department Head$/.test(row.role ?? '');
}

/** Every agent id the repository itself ships: department heads, shipped identities and aliases, and the kept/standard ids. */
const SHIPPED_AGENT_IDS: ReadonlySet<string> = (() => {
  const table = groupsFile as unknown as {
    aliases?: Record<string, string>;
    departments: Record<string, {
      agent?: string;
      specialties?: string[];
      industry?: string[];
      library_only?: string[];
      compatibility?: string[];
    }>;
  };
  const ids = new Set([
    'main', 'dept-ceo', 'remote-rescue', 'dept-rescue-rangers', 'dept-presentations',
    'dept-podcast', 'dept-master-orchestrator', 'dept-general-task',
  ]);
  for (const [id, dept] of Object.entries(table.departments)) {
    ids.add(dept.agent || `dept-${id}`);
    for (const list of [dept.specialties, dept.industry, dept.library_only, dept.compatibility]) {
      for (const name of list ?? []) ids.add(`dept-${name}`);
    }
  }
  for (const alias of Object.keys(table.aliases ?? {})) ids.add(`dept-${alias}`);
  return new Set([...ids].map((id) => id.toLowerCase()));
})();

/** The trio role types and "<role> -- <department>" names add-department.sh and lib-trio-quad-rows.py write. */
const TRIO_ROLE_TYPES = new Set(['qc', 'research', 'deep-research', 'devils-advocate', 'healer']);
const TRIO_ROLE_TITLES = new Set(['QC Specialist', 'Deep Research Specialist', "Devil's Advocate", 'Healer']);

/** The exact role / description pairs seed.ts writes (the Orchestrator, then its demo agents). */
const SEED_TEXT: ReadonlyArray<readonly [string, string]> = [
  ['Team Lead & Orchestrator', 'The master orchestrator who coordinates all agents and manages the mission queue'],
  ['Code & Automation', 'Writes code, creates automations, handles technical tasks'],
  ['Research & Analysis', 'Gathers information, analyzes data, provides insights'],
  ['Content & Documentation', 'Creates content, writes documentation, handles communications'],
  ['Creative & Design', 'Handles visual design, UX decisions, creative work'],
];

export interface OriginCard {
  id: string;
  name?: string | null;
  role?: string | null;
  role_type?: string | null;
  description?: string | null;
  openclaw_agent_id?: string | null;
}

/**
 * True only when this card is PROVABLY ours: written by a shipped seeder, by
 * provisioning or by the converter, or standing for an agent the repository
 * ships. Same test as the onboarding converter's `_proven_ours`
 * (23-ai-workforce-blueprint/scripts/core_ceo_repair.py) without its receipt,
 * which the app does not have: a card the converter folded, made or rebound
 * reads unknown here and is left as it is. Where the card sits, that no live
 * agent answers it, and its name alone prove nothing; a missing column reads
 * unknown.
 */
export function isProvablyOurCard(card: OriginCard): boolean {
  const id = card.id ?? '';
  const role = card.role ?? '';
  if (isShippedSeedRow({ id, role, role_type: card.role_type })) return true;
  if (id.startsWith('legacy-agent-')) return true;
  if (SHIPPED_AGENT_IDS.has(id.toLowerCase())) return true;
  if (card.openclaw_agent_id && SHIPPED_AGENT_IDS.has(card.openclaw_agent_id.toLowerCase())) return true;
  if (MINTED_HEAD_ID.test(id)) {
    if (TRIO_ROLE_TYPES.has(card.role_type ?? '')) return true;
    if (TRIO_ROLE_TITLES.has(role) && (card.name ?? '').startsWith(`${role} -- `)) return true;
  }
  if (SEED_TEXT.some(([r, d]) => r === role && d === (card.description ?? ''))) return true;
  return false;
}

/**
 * The head the departments route gives a client-created department.
 * FIX-A6: new rows carry role "Head Of <name>"; rows minted before that
 * change carry "<name> Department Head". Both mark a custom department's
 * head whose rows are never retired -- accepting only the new spelling
 * would retire every pre-existing custom head on the next reconcile.
 */
function isCustomDepartmentHead(row: { id: string; role?: string | null; role_type?: string | null }): boolean {
  const role = row.role ?? '';
  return !isShippedSeedRow(row) && (/Department Head$/.test(role) || role.startsWith('Head Of '));
}

function hasColumn(db: Database.Database, table: string, column: string): boolean {
  return (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(
    (c) => c.name === column,
  );
}

interface AgentRow {
  id: string;
  name: string;
  role: string | null;
  role_type: string | null;
  description?: string | null;
  is_master: number | null;
  is_active: number | null;
  workspace_id: string | null;
  openclaw_agent_id?: string | null;
}

interface WorkspaceRow {
  id: string;
  slug: string | null;
  company_id: string | null;
  head_agent_id: string | null;
  archived_at?: string | null;
}

/** A client's own company: not `default`, and not one set aside as `_archived...`. */
function isClientCompany(companyId: string | null): boolean {
  return !isSentinelCompanyId(companyId) && !companyId!.startsWith('_archived');
}

/**
 * Move every open task of `from` to `to`, another card of the same registered
 * agent. Open is the heal pass's test: not `done`, not archived; blocked,
 * running and in-review tasks included. Returns how many moved.
 *
 * WORKSPACE. The app starts a task only when its card sits in the task's
 * workspace or is that workspace's head, inside one company
 * (`normalizeIntakeForDispatch`). A task in `from`'s own workspace that would
 * fail that test goes along to `to`'s, keeping its department as
 * `commitIntakeAssignment` does. It never crosses from one company to another
 * (`default` means "no company yet"), and work in an archived workspace or a
 * set-aside company stays where it is.
 *
 * SAME AGENT, NEW CARD. The other reassign paths change the worker, so they
 * refuse a task with a live attempt and let the triggers of migration 132 void
 * its reason and persona check. Here the worker is the same one, so what is
 * recorded under the old card follows the task. Left behind, a running job's
 * finish is refused (`execution_superseded`) and a finished card in review can
 * never reach `done` (`requirePersonaConformanceForCompletion`).
 */
function moveOpenTasks(
  db: Database.Database,
  from: AgentRow,
  to: AgentRow,
  workspaces: ReadonlyMap<string, WorkspaceRow>,
  now: string,
): number {
  const tasks = db
    .prepare(
      `SELECT id, workspace_id, assignment_version, routing_reason, persona_input_revision FROM tasks
        WHERE assigned_agent_id = ? AND status != 'done' AND archived_at IS NULL`,
    )
    .all(from.id) as Array<{
    id: string;
    workspace_id: string | null;
    assignment_version: number;
    routing_reason: string | null;
    persona_input_revision: number;
  }>;
  if (tasks.length === 0) return 0;

  const move = db.prepare(
    'UPDATE tasks SET assigned_agent_id = ?, workspace_id = ?, updated_at = ? WHERE id = ?',
  );
  const restore = db.prepare('UPDATE tasks SET routing_reason = ?, persona_input_revision = ? WHERE id = ?');
  const moveAttempt = db.prepare(
    `UPDATE task_executions
        SET agent_id = ?, worker_context = ?,
            assignment_version = (SELECT t.assignment_version FROM tasks t WHERE t.id = task_executions.task_id)
      WHERE task_id = ? AND agent_id = ? AND assignment_version = ?`,
  );
  const moveReports = db.prepare(
    `UPDATE task_activities SET agent_id = ?
      WHERE task_id = ? AND agent_id = ? AND json_valid(metadata) AND json_extract(metadata, '$.kind') = 'persona_used'`,
  );
  // The executor an owner pinned (`commitAutoRouteDecision`, which also creates the table).
  const movePin = hasColumn(db, 'task_execution_preferences', 'executor_agent_id')
    ? db.prepare(
        `UPDATE task_execution_preferences
            SET executor_agent_id = ?, policy_revision = policy_revision + 1, updated_at = ?
          WHERE task_id = ? AND executor_agent_id = ?`,
      )
    : null;

  const home = workspaces.get(to.workspace_id ?? '');
  // The value `workerContext()` in execution-attempts.ts compares.
  const workerContext = JSON.stringify([
    to.workspace_id, to.role_type, to.openclaw_agent_id ?? null, home?.company_id ?? null,
  ]);
  for (const task of tasks) {
    const lane = workspaces.get(task.workspace_id ?? '');
    const goesAlong =
      lane !== undefined &&
      home !== undefined &&
      lane.id === from.workspace_id &&
      lane.archived_at == null &&
      home.archived_at == null &&
      (lane.company_id === home.company_id
        ? lane.head_agent_id !== to.id
        : isSentinelCompanyId(lane.company_id));
    move.run(to.id, goesAlong ? home.id : task.workspace_id, now, task.id);
    restore.run(task.routing_reason, task.persona_input_revision, task.id);
    moveAttempt.run(to.id, workerContext, task.id, from.id, task.assignment_version);
    moveReports.run(to.id, task.id, from.id);
    movePin?.run(to.id, now, task.id, from.id);
  }
  console.log(`[roster-reconcile] ${tasks.length} open task(s) moved from ${from.id} to ${to.id}`);
  return tasks.length;
}

/**
 * Reconcile the `agents` table against the registry. Read `entries` from the
 * gateway (`agents.list`) or from `openclaw.json`; both carry `id` + a name.
 *
 * Never deletes. Never runs when the registry is empty: an unreadable registry
 * is not an empty roster, and retiring every row on a gateway hiccup would hide
 * the whole workforce from every screen.
 */
export function reconcileAgentRoster(
  db: Database.Database,
  entries: readonly RegistryEntry[],
): ReconcileResult {
  const result: ReconcileResult = {
    markedInactive: 0,
    unknownOriginCards: [],
    reactivated: 0,
    movedTasks: 0,
    masterRowId: null,
    renamedHeads: 0,
    created: 0,
    missingRegistered: [],
    total: 0,
    active: 0,
  };
  const count = (sql: string, ...args: unknown[]) =>
    (db.prepare(sql).get(...args) as { n: number }).n;

  if (entries.length === 0) {
    // Nothing is marked. `active` is the CURRENT active count, never the total:
    // returning the total would claim a retiring pass that did not happen.
    result.total = count('SELECT COUNT(*) AS n FROM agents');
    result.active = hasColumn(db, 'agents', 'is_active')
      ? count('SELECT COUNT(*) AS n FROM agents WHERE is_active = 1')
      : result.total;
    return result;
  }
  if (!hasColumn(db, 'agents', 'is_active')) {
    // migration 189 not applied yet (pre-migration DB): nothing to mark on.
    result.total = count('SELECT COUNT(*) AS n FROM agents');
    result.active = result.total;
    return result;
  }

  const registered = new Set(entries.map((e) => e.id));
  const mainId = mainRegistryId(entries);
  const hasOpenClawId = hasColumn(db, 'agents', 'openclaw_agent_id');
  const hasDescription = hasColumn(db, 'agents', 'description');

  const rows = db
    .prepare(
      `SELECT id, name, role, role_type, is_master, is_active, workspace_id${hasOpenClawId ? ', openclaw_agent_id' : ''}${hasDescription ? ', description' : ''}
         FROM agents`,
    )
    .all() as AgentRow[];

  // Workspaces that are a CLIENT'S OWN team, not a shipped department. The one
  // rule the rest of the app uses: `departmentGroupForWorkspaceRow` returns the
  // shipped group for a department row and NULL for a client-created team. A
  // client's rows in their own team are never retired; a shipped department's
  // stale seed rows ARE (that is the Mac's 414-for-70 defect: `billing-finance`,
  // `legal` and `podcast` seed rows no longer registered yet kept active).
  // The workspaces query is read with the columns that exist on this DB, and a
  // missing table degrades to "no custom teams" rather than aborting the pass.
  const customWorkspaces = new Set<string>();
  try {
    const wsRows = db
      .prepare('SELECT id, slug, name FROM workspaces')
      .all() as Array<{ id: string; slug: string | null; name: string | null }>;
    for (const ws of wsRows) {
      if (departmentGroupForWorkspaceRow(ws) === null) customWorkspaces.add(ws.id);
    }
  } catch (err) {
    console.log(`[roster-reconcile] workspaces unreadable, treating every workspace as shipped: ${(err as Error).message}`);
  }

  // Also a client-created workspace: the departments route gives it a head
  // whose role is "Head Of <name>" or "<name> Department Head". Its seeded
  // head/trio rows are the client's too and are never retired.
  for (const row of rows) {
    if (row.workspace_id && isCustomDepartmentHead(row)) customWorkspaces.add(row.workspace_id);
  }

  // A head row is the one its workspace points at (migration 028). Its name is
  // the runtime's to spell; every other row keeps the name the operator gave it.
  const headIds = new Set(
    (db.prepare('SELECT head_agent_id FROM workspaces WHERE head_agent_id IS NOT NULL').all() as {
      head_agent_id: string;
    }[]).map((r) => r.head_agent_id),
  );

  const workspaces = new Map(
    (db.prepare('SELECT * FROM workspaces').all() as WorkspaceRow[]).map((w) => [w.id, w]),
  );
  const liveWorkspaces = [...workspaces.values()].filter((w) => w.archived_at == null);
  const onlyDefaultCompany = [...workspaces.values()].every((w) => isSentinelCompanyId(w.company_id));

  /** The header's order for the cards of one registered id: the lowest stays, table order breaks a tie. */
  const cardRank = (row: AgentRow, regId: string): number => {
    const heads = liveWorkspaces.filter((w) => w.head_agent_id === row.id);
    const home = workspaces.get(row.workspace_id ?? '');
    const inDefault = home !== undefined && isSentinelCompanyId(home.company_id);
    if (home && !onlyDefaultCompany && (home.archived_at != null || !(inDefault || isClientCompany(home.company_id)))) {
      return heads.length > 0 ? 7 : 8;
    }
    const own = inDefault ? [] : heads.filter((w) => isClientCompany(w.company_id));
    if (own.length > 0) {
      const ownSlug = own.some((w) => canonicalDeptSlug(w.slug) === canonicalDeptSlug(regId));
      return (ownSlug ? 0 : 2) + ((row.is_active ?? 1) !== 0 ? 0 : 1);
    }
    if (home && !inDefault) return 4;
    return heads.length > 0 ? 5 : 6;
  };
  const cardsOf = new Map<string, AgentRow[]>(); // registered id -> its cards, the one that stays first
  for (const row of rows) {
    const regId = registeredIdForRow(row, registered);
    if (regId) cardsOf.set(regId, [...(cardsOf.get(regId) ?? []), row]);
  }
  for (const [regId, cards] of cardsOf) cards.sort((a, b) => cardRank(a, regId) - cardRank(b, regId));

  const now = new Date().toISOString();
  const setActive = db.prepare('UPDATE agents SET is_active = ?, updated_at = ? WHERE id = ?');
  const setName = db.prepare('UPDATE agents SET name = ?, updated_at = ? WHERE id = ?');
  const setHead = db.prepare('UPDATE workspaces SET head_agent_id = ? WHERE id = ?');
  const clearMaster = db.prepare('UPDATE agents SET is_master = 0, updated_at = ? WHERE is_master = 1 AND id != ?');
  const setMaster = db.prepare('UPDATE agents SET is_master = 1, updated_at = ? WHERE id = ? AND is_master IS NOT 1');

  const activeRowFor = new Map<string, string>(); // registered id -> its active CC row
  const unknownOriginCards: string[] = [];

  const tx = db.transaction(() => {
    // Heads and open tasks first: no card is switched off while either still names it.
    for (const [regId, [kept, ...others]] of cardsOf) {
      activeRowFor.set(regId, kept.id);
      for (const ws of liveWorkspaces) {
        if (!others.some((old) => old.id === ws.head_agent_id)) continue;
        console.log(`[roster-reconcile] workspace ${ws.id} is now headed by ${kept.id} (was ${ws.head_agent_id})`);
        setHead.run(kept.id, ws.id);
        ws.head_agent_id = kept.id;
      }
      for (const old of others) result.movedTasks += moveOpenTasks(db, old, kept, workspaces, now);
    }

    for (const row of rows) {
      const regId = registeredIdForRow(row, registered);
      // ACTIVE means "the runtime runs this agent", plus whatever sits in a team
      // the CLIENT created (status row A16: a custom team's agents are never
      // hidden) and a non-seed row with no workspace at all.
      // The ONE exception inside a client team is a Skill-23 artifact (the
      // `healer` / `deep-research` rows the 2026-12-06 pass wrote): that is not
      // the client's agent, it is a retired build's leftover.
      // A shipped seeder row (`head-agent-*`, `qc/research/da-*`, `dept-*`, the
      // podcast seeds, a 16-hex minted head) is active ONLY when the runtime
      // registers it — exactly what "414 records for 70 agents" means. Never
      // deleted: registering the agent again reactivates its row next pass.
      // A card is switched off ONLY when it is provably ours; an unknown-origin
      // card keeps its switch (an inactive one is never switched back on) and an
      // active one is reported. The client-team and no-workspace rules are as before.
      const inClientTeam = row.workspace_id !== null && customWorkspaces.has(row.workspace_id);
      const skill23Artifact = SEED_ROLE_TYPES.has(row.role_type ?? '');
      const clientKeep =
        (inClientTeam && !skill23Artifact) ||
        (row.workspace_id === null && !isShippedSeedRow(row));
      const provenOurs = regId === null && isProvablyOurCard(row);
      const keep =
        regId !== null ||
        clientKeep ||
        (provenOurs ? false : (row.is_active ?? 1) !== 0);
      if (regId === null && !provenOurs && keep) unknownOriginCards.push(row.id);
      const want = keep ? 1 : 0;
      // One active row per registered id.
      if (regId !== null && activeRowFor.get(regId) !== row.id) {
        if ((row.is_active ?? 1) !== 0) {
          setActive.run(0, now, row.id);
          result.markedInactive++;
        }
        continue;
      }
      if ((row.is_active ?? 1) !== want) {
        setActive.run(want, now, row.id);
        if (want === 1) result.reactivated++;
        else result.markedInactive++;
      }
    }

    // A head's record carries the runtime's spelling ("Head Of ...", cap O,
    // status row A6). Scoped to a head row or a row that already carries the
    // shipped "Head of" title — a client's own agent name is never touched.
    for (const row of rows) {
      const isHead = headIds.has(row.id);
      if (!isHead && !/^Head of /.test(row.name)) continue;
      const next = canonicalHeadName(row.name);
      if (next !== row.name) {
        setName.run(next, now, row.id);
        result.renamedHeads++;
      }
    }
  });
  tx();
  result.unknownOriginCards = [...new Set(unknownOriginCards)].sort();
  console.log(
    `[roster-reconcile] ${result.unknownOriginCards.length} active card(s) of unknown origin left active (no registered agent)` +
      (result.unknownOriginCards.length ? `: ${result.unknownOriginCards.join(', ')}` : ''),
  );

  // A registered agent the board has no row for gets one — from the registry's
  // own id and name. `main` is the case that matters: without its row there is
  // nothing to carry is_master = 1, which is exactly the Mac's "0 of 414".
  const insert = db.prepare(`
    INSERT INTO agents
      (id, name, role, ${hasDescription ? 'description, ' : ''}avatar_emoji, status, is_master, workspace_id,
       specialist_type, created_at, updated_at, is_active)
    VALUES (?, ?, ?, ${hasDescription ? '?, ' : ''}'🤖', 'standby', 0, ?, 'permanent', ?, ?, 1)
  `);
  // The agents.workspace_id FK needs a workspace that EXISTS: a `dept-<slug>`
  // agent belongs to its own slug when that row exists, else to any real
  // workspace this box has. No workspace at all -> no row is created and every
  // registered agent is reported in `missingRegistered` (never an FK failure).
  const wsExists = db.prepare('SELECT 1 FROM workspaces WHERE id = ?');
  const anyWs = db
    .prepare("SELECT id FROM workspaces ORDER BY sort_order ASC, id ASC LIMIT 1")
    .get() as { id: string } | undefined;
  const fallbackWs = (wsExists.get('default') ? 'default' : null) ?? anyWs?.id ?? null;
  for (const entry of entries) {
    if (activeRowFor.has(entry.id)) continue;
    const regId = entry.id;
    if (!fallbackWs) break; // no workspace to hang a row on; reported below
    const slug = /^dept-(.+)$/.exec(regId)?.[1] ?? null;
    const wsId = slug && wsExists.get(slug) ? slug : fallbackWs;
    const name = canonicalHeadName(registryName(entry) ?? regId);
    try {
      const values = [regId, name, name, ...(hasDescription ? [`Synced from the OpenClaw registry (${regId}).`] : []), wsId, now, now];
      insert.run(...values);
      result.created++;
      activeRowFor.set(regId, regId);
    } catch (err) {
      console.log(`[roster-reconcile] could not add a row for ${regId}: ${(err as Error).message}`);
    }
  }

  // The CEO row may have just been minted; give it its master flag.
  if (mainId) {
    const masterRow = activeRowFor.get(mainId) ?? null;
    if (masterRow) {
      clearMaster.run(now, masterRow);
      setMaster.run(now, masterRow);
      result.masterRowId = masterRow;
    }
  }

  result.missingRegistered = [...registered].filter((id) => !activeRowFor.has(id)).sort();
  result.total = count('SELECT COUNT(*) AS n FROM agents');
  result.active = count('SELECT COUNT(*) AS n FROM agents WHERE is_active = 1');
  return result;
}
