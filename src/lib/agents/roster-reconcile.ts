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
 *   src/lib/db/migrations.ts:9763      ensureWorkspaceHeadAgents -> head-agent-<ws>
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

export interface RegistryEntry {
  id: string;
  name?: string | null;
  identity?: { name?: string | null } | null;
}

export interface ReconcileResult {
  /** Rows flipped to is_active = 0 because no registered agent claims them. */
  markedInactive: number;
  /** Rows brought back to is_active = 1 because a registered agent claims them. */
  reactivated: number;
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
const SEED_ROLE_TYPES = new Set(['healer', 'deep-research']);

/** A row the shipped seeders wrote (never a client's own agent). */
function isShippedSeedRow(row: { id: string; role_type?: string | null }): boolean {
  return SEED_ID.test(row.id) || SEED_ROLE_TYPES.has(row.role_type ?? '');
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
    reactivated: 0,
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

  const rows = db
    .prepare(
      `SELECT id, name, role, role_type, is_master, is_active, workspace_id${hasOpenClawId ? ', openclaw_agent_id' : ''}
         FROM agents`,
    )
    .all() as Array<{
    id: string;
    name: string;
    role: string | null;
    role_type: string | null;
    is_master: number | null;
    is_active: number | null;
    workspace_id: string | null;
    openclaw_agent_id?: string | null;
  }>;

  // A head row is the one its workspace points at (migration 028). Its name is
  // the runtime's to spell; every other row keeps the name the operator gave it.
  const headIds = new Set(
    (db.prepare('SELECT head_agent_id FROM workspaces WHERE head_agent_id IS NOT NULL').all() as {
      head_agent_id: string;
    }[]).map((r) => r.head_agent_id),
  );

  const now = new Date().toISOString();
  const setActive = db.prepare('UPDATE agents SET is_active = ?, updated_at = ? WHERE id = ?');
  const setName = db.prepare('UPDATE agents SET name = ?, updated_at = ? WHERE id = ?');
  const clearMaster = db.prepare('UPDATE agents SET is_master = 0, updated_at = ? WHERE is_master = 1');
  const setMaster = db.prepare('UPDATE agents SET is_master = 1, updated_at = ? WHERE id = ?');

  const activeRowFor = new Map<string, string>(); // registered id -> its active CC row

  // Workspaces a client created in the Command Center: the departments route
  // gives them a hex-id head whose role is "<name> Department Head". Their
  // seeded head/trio rows are the client's too and are never retired.
  const customWorkspaces = new Set<string>();
  for (const row of rows) {
    if (row.workspace_id && isCustomDepartmentHead(row)) customWorkspaces.add(row.workspace_id);
  }

  const tx = db.transaction(() => {
    for (const row of rows) {
      // Only a SHIPPED seed row can be retired. A client's own agent (uuid id,
      // no registry id) and a custom department's rows are never touched.
      if (!isShippedSeedRow(row) || (row.workspace_id && customWorkspaces.has(row.workspace_id))) {
        if ((row.is_active ?? 1) !== 1) {
          // A row an earlier build wrongly retired comes back.
          setActive.run(1, now, row.id);
          result.reactivated++;
        }
        const own = registeredIdForRow(row, registered);
        if (own && !activeRowFor.has(own)) activeRowFor.set(own, row.id);
        continue;
      }
      const regId = registeredIdForRow(row, registered);
      // One active row per registered id: the first row that IS that id wins;
      // a second row claiming the same registry id (a duplicate binding) does not.
      const keep = regId !== null && !activeRowFor.has(regId);
      const want = keep ? 1 : 0;
      if ((row.is_active ?? 1) !== want) {
        setActive.run(want, now, row.id);
        if (want === 1) result.reactivated++;
        else result.markedInactive++;
      }
      if (keep && regId) activeRowFor.set(regId, row.id);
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

  // A registered agent the board has no row for gets one — from the registry's
  // own id and name. `main` is the case that matters: without its row there is
  // nothing to carry is_master = 1, which is exactly the Mac's "0 of 414".
  const insert = db.prepare(`
    INSERT INTO agents
      (id, name, role, description, avatar_emoji, status, is_master, workspace_id,
       specialist_type, created_at, updated_at, is_active)
    VALUES (?, ?, ?, ?, '🤖', 'standby', 0, ?, 'permanent', ?, ?, 1)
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
      insert.run(regId, name, name, `Synced from the OpenClaw registry (${regId}).`, wsId, now, now);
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
      clearMaster.run(now);
      setMaster.run(now, masterRow);
      result.masterRowId = masterRow;
    }
  }

  result.missingRegistered = [...registered].filter((id) => !activeRowFor.has(id)).sort();
  result.total = count('SELECT COUNT(*) AS n FROM agents');
  result.active = count('SELECT COUNT(*) AS n FROM agents WHERE is_active = 1');
  return result;
}
