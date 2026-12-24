/**
 * OpenClaw Agent Sync — ingests Skill-23 specialist agents from the OpenClaw
 * gateway into the Command Center's agents table.
 *
 * PROBLEM (MR-14): Only the head orchestrator + trio agents
 * (QC / Research / Devil's Advocate) are auto-seeded by the CC.  The full
 * specialist roster that Skill-23 (AI Workforce Interview) creates on the
 * OpenClaw gateway never makes it into the agents table, so newly onboarded
 * specialists are invisible to routing, the board's agent pill, and task
 * dispatch.
 *
 * FIX: On boot (instrumentation.ts) and on converge (POST /api/system/converge),
 * call the gateway's `agents.list` RPC — the authoritative roster of configured
 * agents — and UPSERT each specialist into the CC `agents` table, carrying over
 * the display name, emoji, and model the operator chose on the gateway.
 *
 * This is deliberately ASYNC and fire-and-forget on boot — the synchronous
 * runMigrations() does NOT block on a gateway RPC.  The instrumentation hook
 * (which runs AFTER migrations complete) triggers the async ingest once the
 * gateway connection is established.
 *
 * Invariants:
 *   • NEVER touches the master Orchestrator row (is_master=1).
 *   • NEVER touches the gateway's default/main orchestrator agent.
 *   • NEVER touches CC-generated trio/head agent rows (qc-agent-*, research-agent-*, da-agent-*, head-agent-*).
 *   • Gateway-unreachable → logged and skipped (non-fatal).  The converge
 *     endpoint can retry later when the gateway is ready.
 *   • Idempotent — keyed on the agent's own stable gateway id, with an
 *     ON CONFLICT UPDATE on re-sync so data stays current.
 *   • A synced specialist is marked specialist_type='permanent' ON PURPOSE: it
 *     is part of the operator's configured Skill-23 workforce, NOT a transient
 *     on-call subagent, so the on-call cleanup sweep must never reap it.  (If a
 *     future sweep assumes on-call agents are the cleanable set, synced
 *     specialists are deliberately immune — see the operator runbook.)
 *   • Emoji precedence — a real emoji chosen on the gateway wins; if the
 *     operator cleared it (empty string) the CC keeps the existing avatar
 *     rather than overwriting it with an inferred one.  Inference is only used
 *     when no avatar exists yet (first insert).
 */

import { getDb } from '@/lib/db';
import { canonicalDeptSlug } from '@/lib/routing/canonical-slug';
import { departmentGroupOf } from '@/lib/routing/departments.config';
import { reconcileAgentRoster, type ReconcileResult } from '@/lib/agents/roster-reconcile';
import {
  getOpenClawClient,
  type OpenClawAgentEntry,
  type OpenClawAgentsList,
} from './client';

/* ─────────────────────────────── Helpers ───────────────────────────────────── */

function str(v: unknown, fallback: string): string {
  if (typeof v === 'string' && v.trim()) return v.trim();
  return fallback;
}

/** Map a name/role string to an emoji via keyword match. */
function inferEmoji(name: string): string {
  if (!name) return '🤖';
  const n = name.toLowerCase();
  const map: Record<string, string> = {
    writer: '✍️', writing: '✍️', copywriter: '✍️', copy: '✍️',
    designer: '🎨', design: '🎨', graphics: '🎨', graphic: '🎨',
    developer: '💻', dev: '💻', engineer: '💻', engineering: '💻', coder: '💻',
    researcher: '🔬', research: '🔬', analyst: '📊', analytics: '📊',
    marketer: '📢', marketing: '📢', ads: '📢', advertising: '📢',
    sales: '💰', seller: '💰', closer: '💰',
    support: '🛟', 'customer service': '🛟', 'help desk': '🛟',
    manager: '📋', director: '📋', head: '📋', lead: '📋',
    legal: '⚖️', lawyer: '⚖️', compliance: '⚖️',
    finance: '💵', billing: '💵', accounting: '💵',
    social: '📱', 'social media': '📱',
    video: '🎬', film: '🎬', editor: '🎬',
    audio: '🎧', podcast: '🎧', music: '🎧', sound: '🎧',
    presenter: '📽️', presentation: '📽️', deck: '📽️',
    coach: '🎯', coaching: '🎯',
    course: '📚', curriculum: '📚',
    community: '👥', moderator: '👥',
    assistant: '🤖', pa: '🤖',
    security: '🛡️', threat: '🛡️', auditor: '🛡️',
    qc: '🔍', quality: '🔍',
    strategist: '🧠', strategy: '🧠',
    photographer: '📸', photo: '📸',
    funnel: '🌀', funnels: '🌀',
    app: '📱', mobile: '📱',
  };
  for (const [key, emoji] of Object.entries(map)) {
    if (n.includes(key)) return emoji;
  }
  return '🤖';
}

/** True for CC-generated deterministic agent ids (trio + heads). */
function isCcManagedAgentId(id: string): boolean {
  return /^(qc|research|da)-agent-/.test(id) || /^head-agent-/.test(id);
}

/**
 * Resolve a workspace id from a department slug. `found=false` means no real
 * workspace row matched — `id` still falls back to the slug itself (or
 * 'default') so a caller that doesn't check `found` keeps today's behavior,
 * but a caller that DOES check it (the id-prefix inference below) can refuse
 * to trust a guess.
 */
function resolveWorkspaceId(db: ReturnType<typeof getDb>, slug: string): { id: string; found: boolean } {
  if (!slug) return { id: 'default', found: false };
  const row = db
    .prepare('SELECT id FROM workspaces WHERE lower(slug) = ? OR lower(id) = ? LIMIT 1')
    .get(slug.toLowerCase(), slug.toLowerCase()) as { id: string } | undefined;
  if (row) return { id: row.id, found: true };
  // Try stripping a 'dept-' prefix (some workspaces have slug='dept-marketing',
  // but the agent's department is just 'marketing').
  if (slug.startsWith('dept-')) {
    const bare = slug.slice(5);
    const row2 = db
      .prepare('SELECT id FROM workspaces WHERE lower(slug) = ? LIMIT 1')
      .get(bare.toLowerCase()) as { id: string } | undefined;
    if (row2) return { id: row2.id, found: true };
  }
  // Fallback: use the slug as the workspace id directly (the workspace may have
  // been created with the slug as its literal id) — NOT a confirmed match.
  return { id: slug, found: false };
}

/**
 * Resolve an agent's department → workspace id from its gateway id and
 * display name. The agent's OWN id wins when it encodes a real department
 * (dept-<slug> / head-agent-<slug>) AND that slug is a CONFIRMED workspace —
 * never a guess. A bare keyword substring match against the display name
 * (inferDeptFromAgentName) is only the fallback: it used to file
 * 'General Counsel' into General Task on the strength of "general" alone
 * (MR-14 regression) — see tests/unit/general-task-vs-default.test.ts.
 * Exported for direct unit testing (no gateway mock needed).
 */
export function resolveAgentDeptWorkspace(
  db: ReturnType<typeof getDb>,
  agentId: string,
  name: string,
): { workspaceId: string; dept: string | null; departmentGroup: string | null } {
  const idMatch = agentId.match(/^dept-(.+)$/) || agentId.match(/^head-agent-(.+)$/);
  const idSlug = idMatch ? canonicalDeptSlug(idMatch[1]) : null;
  const idResolved = idSlug ? resolveWorkspaceId(db, idSlug) : null;
  const nameDept = inferDeptFromAgentName(name);
  const dept = idResolved?.found ? idSlug : nameDept;

  if (idResolved?.found) {
    return { workspaceId: idResolved.id, dept, departmentGroup: departmentGroupOf(dept) };
  }

  // WF-08: on a ten-department board the specialty workspace may not exist yet;
  // the agent then belongs to its real department's workspace, not to 'default'.
  // The GROUP yes comes from the identity the id encodes (`idSlug`) even when
  // that specialty has no workspace row — the id is the agent's department
  // identity, and the group lookup only NAMES a home; it never creates one.
  // The workspace itself is still used only when a row is CONFIRMED.
  const specialty = dept ? resolveWorkspaceId(db, dept) : null;
  const group = departmentGroupOf(dept ?? idSlug);
  if (!specialty?.found && group) {
    const groupWs = resolveWorkspaceId(db, group);
    if (groupWs.found) return { workspaceId: groupWs.id, dept, departmentGroup: group };
  }
  return {
    workspaceId: specialty?.id ?? 'default',
    dept,
    departmentGroup: group,
  };
}

/* ────────────────────────────── Core sync ──────────────────────────────────── */

export interface SyncResult {
  inserted: number;
  updated: number;
  skipped: number;
  /** Summary message suitable for logging. */
  message: string;
  /** WS22-d roster reconciliation, when the sync ran one. */
  roster?: ReconcileResult;
}

/**
 * Sync specialist agents from the OpenClaw gateway into the CC agents table.
 *
 * Strategy:
 *   1. Call agents.list to fetch the gateway's configured agent roster.
 *   2. Filter out the gateway orchestrator/main agent and CC-managed trio/head
 *      ids (those are owned by the CC, never by this sync).
 *   3. Resolve each specialist's department → workspace id from the CC
 *      `workspaces` table (best-effort; falls back to 'default').
 *   4. UPSERT the agent row (keyed on the gateway id, UPDATE on re-sync).
 *
 * Non-fatal: a missing gateway or partial data → logged and the remaining
 * agents are processed.  This is a best-effort sync, not a transaction.
 */
export async function syncSpecialistAgentsFromOpenClaw(): Promise<SyncResult> {
  const result: SyncResult = { inserted: 0, updated: 0, skipped: 0, message: '' };

  // ── 1. Connect to the gateway ─────────────────────────────────────────────
  const client = getOpenClawClient();
  if (!client.isConnected()) {
    try {
      await client.connect();
    } catch (err) {
      result.message = `Gateway unreachable — skipping specialists ingest (non-fatal): ${(err as Error).message}`;
      return result;
    }
  }

  // ── 2. Discover the specialist roster via agents.list ─────────────────────
  // The gateway's `agents.list` RPC is the AUTHORITATIVE source for the Skill-23
  // workforce: it returns every configured agent with its display name, emoji,
  // and model in one call.
  //
  // (FABLE CORRECTION — the original fix discovered agents via sessions.list and
  // then called node.describe per agent id. That is broken: the gateway's
  // node.describe handler ONLY resolves paired *devices/nodes* (it looks the id
  // up in the node catalog and returns "unknown nodeId" otherwise), so EVERY
  // specialist agent id failed to describe and rows were inserted with garbage
  // fallback names like "Agent a1b2c3d4". agents.list is the RPC the MR-14
  // recommendation names, and it returns the real names + emojis directly.)
  let agentsList: OpenClawAgentsList;
  try {
    agentsList = await client.listAgents();
  } catch (err) {
    result.message = `agents.list RPC failed — skipping specialists ingest (non-fatal): ${(err as Error).message}`;
    return result;
  }

  const gatewayAgents: OpenClawAgentEntry[] = Array.isArray(agentsList?.agents)
    ? agentsList.agents
    : [];

  if (gatewayAgents.length === 0) {
    result.message = 'No agents returned by the gateway — nothing to ingest.';
    return result;
  }

  // The gateway's default/main agent is the operator-facing orchestrator bridge;
  // it maps to the CC master Orchestrator, so never ingest it as a specialist.
  const reservedIds = new Set<string>(
    [agentsList.defaultId, agentsList.mainKey, 'main'].filter(
      (x): x is string => typeof x === 'string' && x.trim().length > 0,
    ),
  );

  console.log(`[Agent-Sync] Discovered ${gatewayAgents.length} agent(s) on the gateway.`);

  // ── 3. Upsert each specialist ─────────────────────────────────────────────
  const db = getDb();
  const now = new Date().toISOString();

  // specialist_type is hardcoded to 'permanent' ON PURPOSE: a synced specialist
  // is part of the operator's configured Skill-23 workforce, NOT a transient
  // on-call subagent, so the on-call cleanup sweep must never reap it.  (If a
  // future sweep assumes on-call agents are the cleanable set, synced
  // specialists are deliberately immune — see the operator runbook.)
  //
  // avatar_emoji uses COALESCE(NULLIF(excluded, ''), agents): a real emoji chosen
  // on the gateway wins, but an EMPTY string (operator cleared it) falls back to
  // the existing avatar instead of being overwritten by an inferred one.
  const upsertAgent = db.prepare(`
    INSERT INTO agents
      (id, name, role, description, avatar_emoji, status, is_master,
       workspace_id, model, specialist_type, role_type, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, 'permanent', ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name            = excluded.name,
      role            = excluded.role,
      description     = COALESCE(excluded.description, agents.description),
      avatar_emoji    = COALESCE(NULLIF(excluded.avatar_emoji, ''), agents.avatar_emoji),
      status          = COALESCE(excluded.status, agents.status),
      model           = COALESCE(excluded.model, agents.model),
      role_type       = COALESCE(excluded.role_type, agents.role_type),
      updated_at      = excluded.updated_at
  `);

  for (const entry of gatewayAgents) {
    const agentId = str(entry?.id, '');
    try {
      if (!agentId) {
        result.skipped++;
        continue;
      }

      // Skip the gateway orchestrator / main agent.
      if (reservedIds.has(agentId)) {
        result.skipped++;
        continue;
      }

      // Skip CC-managed agents (trio/head patterns).
      if (isCcManagedAgentId(agentId)) {
        result.skipped++;
        continue;
      }

      // Skip the master orchestrator if it somehow shares an id.
      const existing = db
        .prepare('SELECT is_master FROM agents WHERE id = ?')
        .get(agentId) as { is_master: number } | undefined;
      if (existing?.is_master === 1) {
        result.skipped++;
        continue;
      }

      // Display name: identity.name wins, then entry.name, then a stable fallback.
      const name =
        str(entry.identity?.name, '') ||
        str(entry.name, '') ||
        `Agent ${agentId.length > 8 ? agentId.slice(0, 8) : agentId}`;

      // Resolve department → workspace id (see resolveAgentDeptWorkspace).
      const { workspaceId, dept } = resolveAgentDeptWorkspace(db, agentId, name);

      const role = name;
      const deptForDesc = dept || 'general';
      const description = `${role} for the ${deptForDesc} department (synced from OpenClaw gateway).`;
      const model = str(entry.model, '') || null;
      // agents.list carries no role_type; specialists are the only kind it lists
      // (the orchestrator/main agent is filtered above).
      const roleType = 'specialist';

      const existedBefore = !!db
        .prepare('SELECT 1 FROM agents WHERE id = ?')
        .get(agentId);

      // Emoji precedence:
      //   • A real emoji the operator chose on the gateway always wins.
      //   • On RE-SYNC, any non-real gateway emoji — cleared ('' / null) OR the
      //     field being absent / undefined — means "no emoji from the gateway",
      //     so we keep the CC's existing avatar (pass '' so the upsert's
      //     COALESCE(NULLIF(excluded,''), agents.avatar_emoji) preserves it)
      //     instead of overwriting it with an inferred one.  Over the wire "no
      //     emoji" can arrive as either an explicit ''/null or a missing field,
      //     so we must not depend on that distinction — both preserve.
      //   • On FIRST INSERT with no gateway emoji, fall back to inference so we
      //     never store an empty avatar (matches the module-header invariant:
      //     inference is only used when no avatar exists yet).
      const gatewayEmoji = entry.identity?.emoji;
      let emoji: string;
      if (typeof gatewayEmoji === 'string' && gatewayEmoji.trim()) {
        emoji = gatewayEmoji.trim();
      } else if (existedBefore) {
        emoji = '';
      } else {
        emoji = inferEmoji(name);
      }

      upsertAgent.run(
        agentId, name, role, description, emoji, 'standby',
        workspaceId, model, roleType, now, now,
      );

      if (existedBefore) result.updated++;
      else result.inserted++;
    } catch (err) {
      console.log(
        `[Agent-Sync] error processing agent "${agentId}": ${(err as Error).message}`,
      );
      result.skipped++;
    }
  }

  // ── 4. WS22-d: reconcile the table against the full registry ───────────────
  // The ingest above only ever ADDED rows. Nothing retired the row of an agent
  // the runtime stopped registering, and nothing guaranteed a single master row
  // (measured: 414 rows for 70 registered agents, 0 marked master). The registry
  // this call just read is the authority: rows that ARE a registered id stay
  // active, every other row that is provably ours is marked inactive (never
  // deleted; a client-made card is left as it is), the CEO's own row carries
  // is_master = 1, and a head's row carries the runtime's spelling.
  try {
    const roster = reconcileAgentRoster(
      db,
      gatewayAgents.map((a) => ({
        id: String(a?.id ?? ''),
        name: a?.name ?? null,
        identity: a?.identity ?? null,
      })).filter((a) => a.id),
    );
    result.roster = roster;
    result.message =
      `Ingested ${result.inserted} new + updated ${result.updated} Skill-23 specialist agent(s) ` +
      `from OpenClaw gateway (${result.skipped} agent(s) skipped). ` +
      `Roster: ${roster.active}/${roster.total} active, ${roster.markedInactive} marked inactive, ` +
      `${roster.movedTasks} open task(s) moved to the card that stays, ` +
      `${roster.unknownOriginCards.length} unknown-origin card(s) left active, ` +
      `master row=${roster.masterRowId ?? 'none'}, ${roster.missingRegistered.length} registered with no row.`;
  } catch (err) {
    // A reconcile failure is non-fatal to the ingest and vice versa: both are
    // best-effort boot work and neither may take the other down.
    console.log(`[Agent-Sync] roster reconcile failed (non-fatal): ${(err as Error).message}`);
  }

  return result;
}

/* ────────────────────────────── Helpers ────────────────────────────────────── */

/** Guess a department slug from an agent name like "Marketing Specialist" → "marketing". */
function inferDeptFromAgentName(name: string): string | null {
  if (!name) return null;
  // Pattern: "<Department> <Role>" → extract department.
  const deptKeywords = [
    'marketing', 'sales', 'billing', 'finance', 'support', 'crm',
    'legal', 'research', 'web', 'graphics', 'video', 'audio',
    'social', 'podcast', 'presentations', 'funnels', 'communications',
    'security', 'community', 'coach', 'course', 'app', 'quality',
    // The bare word 'general' used to substring-match names like "General
    // Counsel" straight into the General Task lane (MR-14 regression). The
    // two-word phrase is required so only an actual General Task name matches.
    'general task', 'personal', 'paid', 'openclaw',
  ];
  const lowered = name.toLowerCase();
  for (const kw of deptKeywords) {
    if (lowered.includes(kw)) {
      // Map to canonical slug.
      if (kw === 'billing' || kw === 'finance') return 'billing-finance';
      if (kw === 'support' || kw === 'customer') return 'customer-support';
      if (kw === 'web') return 'web-development';
      if (kw === 'app') return 'app-development';
      if (kw === 'social') return 'social-media';
      if (kw === 'paid') return 'paid-advertisement';
      if (kw === 'openclaw') return 'openclaw-maintenance';
      if (kw === 'personal') return 'personal-assistant';
      if (kw === 'community') return 'community-management';
      if (kw === 'coach') return 'client-coaches';
      if (kw === 'course') return 'course-creator';
      if (kw === 'general task') return 'general-task';
      // I-37 / F-23: Security is a supplemental routing hint, not a floor
      // department. Resolve through the one canonical resolver so the id here
      // and the hint in routing/supplemental-departments.ts can never drift.
      if (kw === 'security') return canonicalDeptSlug(kw);
      return kw;
    }
  }
  return null;
}
