/**
 * Headquarters snapshot roster storage reader (the missing B03 caller).
 *
 * `buildRoster` (./roster.ts) is the pure projection. It needs the company-scoped
 * `workspaces`/`agents` rows and the runtime observations supplied here. This
 * module is the only place the snapshot route reads those rows; it keeps the
 * board's own company scope (including the unconditional fixture-residue
 * exclusion) so the HQ roster cannot show a foreign company's department.
 *
 * It is read-only: no writes, no clock-derived fields except the caller's
 * snapshot envelope. `masterWorkspaceId` is null because no explicit field in
 * this schema names a master workspace (B03/S4: never inferred from a name or
 * slug). `plannedRoles` is empty because this repair has no provisioning
 * receipt source; omitting invented roles is safer than guessing.
 */
import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { getDb } from '@/lib/db';
import { boardWhereClause } from '@/lib/workspaces/board-query';
import { readOpenClawConfig, resolveOpenClawRuntimeRoot } from '@/lib/openclaw/runtime-root';
import { runtimeRegistryEntries } from '@/lib/openclaw/runtime-registry';
import { resolveSpecialistSessionKey } from '@/lib/routing/executor-runtime';
import type { Agent } from '@/lib/types';
import { buildRoster, type HqRosterAgentRow, type HqRosterWorkspaceRow } from './roster';
import type { HqDepartment } from './types';

export type HqRosterLoadResult = {
  departments: HqDepartment[];
  masterWorkspaceId: string | null;
  sortOrder: Readonly<Record<string, number>> | null;
};

type WorkspaceDbRow = {
  id: string;
  name: string;
  slug: string;
  company_id: string | null;
  head_agent_id: string | null;
  archived_at: string | null;
  sort_order: number | null;
};

const ROSTER_CONTEXT = 'hq/snapshot';
const ROSTER_PROBE_SESSION = 'hq-roster-probe';

/**
 * Runtime ids that are BOTH in the installed OpenClaw registry AND present as a
 * runtime directory. This is the S3 precedence-2 installed probe used by
 * buildRoster's `installedRuntimeIds`; a registry entry with no directory is not
 * an installed runtime, and a directory not on the registry is not a current one.
 */
export function installedRuntimeIds(): string[] {
  try {
    const root = resolveOpenClawRuntimeRoot();
    const config = readOpenClawConfig(path.join(root, 'openclaw.json'));
    const agentsDir = path.join(root, 'agents');
    return runtimeRegistryEntries(config ?? {})
      .filter((entry) => {
        try {
          return fs.statSync(path.join(agentsDir, entry.id)).isDirectory();
        } catch {
          return false;
        }
      })
      .map((entry) => entry.id);
  } catch {
    // No readable registry: no runtime can be PROVEN installed (never guess).
    return [];
  }
}

/**
 * Ask the one existing runtime-binding resolver (dispatch path's own prober) for
 * this role row's runtime id. `resolveSpecialistSessionKey` returns a session key
 * `agent:<runtimeId>:<probe>`; only the verified middle id is used here. Any
 * refusal / failure is null (binding unresolved — never a made-up runtime).
 */
function resolvedRuntimeId(agent: Agent, workspaceId: string): string | null {
  try {
    const key = resolveSpecialistSessionKey(agent, ROSTER_PROBE_SESSION, workspaceId, ROSTER_CONTEXT, true);
    if (typeof key !== 'string') return null;
    const prefix = 'agent:';
    const suffix = `:${ROSTER_PROBE_SESSION}`;
    return key.startsWith(prefix) && key.endsWith(suffix)
      ? key.slice(prefix.length, key.length - suffix.length) || null
      : null;
  } catch {
    return null;
  }
}

/**
 * Read one company's roster inputs from production tables and run the same pure
 * `buildRoster` projection the B03 contract defines. The route only calls this
 * for a verified `kind:'self'` installation; that is the operator view (B03's
 * unattributed/legacy records are operator-visible only).
 */
export function loadHqRosterFromDb(db: Database.Database, companyId: string): HqRosterLoadResult {
  const scope = boardWhereClause(companyId, { includeArchived: true });
  // Include archived rows: buildRoster separates them into archivedDepartments.
  // The snapshot's roster field is the active departments array, exactly as B08
  // has always declared; archived rows must not be resurrected as active.
  const workspaces = db
    .prepare(
      `SELECT w.id, w.name, w.slug, w.company_id, w.head_agent_id, w.archived_at, w.sort_order
         FROM workspaces w ${scope.sql}
        ORDER BY COALESCE(w.sort_order, 1000) ASC, w.id ASC`,
    )
    .all(...scope.params) as WorkspaceDbRow[];

  const workspaceIds = workspaces.map((row) => row.id);
  const agentRows: Agent[] = workspaceIds.length
    ? (db
        .prepare(
          `SELECT a.* FROM agents a
            WHERE a.workspace_id IN (${workspaceIds.map(() => '?').join(',')})
            ORDER BY a.id ASC`,
        )
        .all(...workspaceIds) as Agent[])
    : [];

  // An open task link = a non-terminal, non-archived task assigned to the agent.
  // Done work is not a current work signal; archived rows are board-hidden.
  const activeByAgent = new Map<string, string[]>();
  if (agentRows.length) {
    const tasks = db
      .prepare(
        `SELECT t.id AS id, t.assigned_agent_id AS agentId
           FROM tasks t
          WHERE t.assigned_agent_id IN (${agentRows.map(() => '?').join(',')})
            AND t.status != 'done'
            AND t.archived_at IS NULL
          ORDER BY t.id ASC`,
      )
      .all(...agentRows.map((row) => row.id)) as { id: string; agentId: string }[];
    for (const task of tasks) {
      const list = activeByAgent.get(task.agentId);
      if (list) list.push(task.id);
      else activeByAgent.set(task.agentId, [task.id]);
    }
  }

  const installed = installedRuntimeIds();
  // A box with no runtime directory tree has no runtime to resolve. Skipping the
  // per-agent probe then is both faster and honest; it also avoids the resolver's
  // loud "no specialist runtime" diagnostics on every HQ snapshot of such a box.
  let hasRuntimeAgentsDir = false;
  try {
    hasRuntimeAgentsDir = fs.statSync(path.join(resolveOpenClawRuntimeRoot(), 'agents')).isDirectory();
  } catch { hasRuntimeAgentsDir = false; }
  const rosterAgents: HqRosterAgentRow[] = agentRows.map((agent) => ({
    id: agent.id,
    workspaceId: agent.workspace_id,
    displayName: agent.name ?? '',
    role: agent.role ?? '',
    isMaster: agent.is_master === true,
    status: typeof agent.status === 'string' ? agent.status : null,
    observedAt: typeof agent.updated_at === 'string' ? agent.updated_at : null,
    staffingRaw: typeof agent.specialist_type === 'string' ? agent.specialist_type : null,
    openclawAgentId: agent.openclaw_agent_id ?? null,
    resolvedRuntimeId: hasRuntimeAgentsDir ? resolvedRuntimeId(agent, agent.workspace_id) : null,
    activeTaskIds: activeByAgent.get(agent.id) ?? [],
  }));

  const rosterWorkspaces: HqRosterWorkspaceRow[] = workspaces.map((row) => ({
    id: row.id,
    slug: row.slug,
    name: row.name,
    companyId: row.company_id,
    headAgentId: row.head_agent_id,
    archivedAt: row.archived_at,
    sortOrder: row.sort_order,
    // No provisioning receipt column exists in this schema: never invent one.
    provisioningRaw: null,
  }));

  const projection = buildRoster({
    companyId,
    viewer: 'operator',
    workspaces: rosterWorkspaces,
    agents: rosterAgents,
    installedRuntimeIds: installed,
  });

  const sortOrder: Record<string, number> = {};
  for (const row of workspaces) {
    if (typeof row.sort_order === 'number' && Number.isFinite(row.sort_order)) sortOrder[row.id] = row.sort_order;
  }

  return {
    departments: projection.departments,
    masterWorkspaceId: null,
    sortOrder: Object.keys(sortOrder).length ? sortOrder : null,
  };
}

/** Production entry point for hqSnapshotRouteDeps: reads the app's live DB. */
export function loadHqRoster(companyId: string): HqRosterLoadResult {
  return loadHqRosterFromDb(getDb(), companyId);
}
