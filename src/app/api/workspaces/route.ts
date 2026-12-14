import { NextRequest, NextResponse } from 'next/server';
import { getDb } from '@/lib/db';
import { resolveActiveCompanyId } from '@/lib/company';
import { boardWhereClause, assertBoardNotSilentlyEmpty, BoardScopeError } from '@/lib/workspaces/board-query';
import type { Workspace, WorkspaceStats, TaskStatus } from '@/lib/types';

export const dynamic = 'force-dynamic';
export const revalidate = 0;

// Helper to generate slug from name
function generateSlug(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

/**
 * Active-company scoping for the Kanban board (floor invariant, fix #4).
 *
 * The board query previously had NO company filter, so a FOREIGN company's
 * workspace rows (e.g. left over from a mis-attributed seed) leaked onto the
 * board. We scope the board to the active client company. The `'default'`
 * sentinel / NULL rows are the box's OWN unattributed workspaces (single-tenant),
 * NOT a foreign company, so they are kept — this prevents a blank board on a box
 * whose rows have not yet been re-homed while still excluding other companies.
 * When no active company can be resolved (un-branded box) we DO NOT company-filter.
 *
 * C8 — regardless of company scoping (even on an un-branded box), EXACT
 * test/fixture-residue workspace slugs (smoke-test-dept, no-script-dept — see
 * ../../../lib/test-residue.ts) are ALWAYS excluded. A client's board must
 * never show a QC smoke-test workspace just because company attribution
 * hasn't run yet.
 */
/**
 * C6 / AUD-16 — the board hides soft-archived departments.
 *
 * `archived_at` is stamped when a department lands in the honored declined set
 * (the owner's provenanced NO), so the `archived_at IS NULL` term inside
 * `boardWhereClause` is what makes a decline actually take the department OFF the
 * board. The row is PRESERVED, never deleted — `?includeArchived=true` opts back
 * in so archived departments stay fully retrievable for audit / restore. Exactly
 * the posture /api/tasks already takes for cards (migration 058).
 *
 * The clause itself lives in `@/lib/workspaces/board-query` because the converge
 * parity assertion (`chosen == provisioned == displayed`) must compare against
 * THIS query, not a copy of it that could drift.
 *
 * C8 note (merge of cc-c8-c10 + cc-archive-lifecycle): the test/fixture-residue
 * slug exclusion that used to live here as a local `companyScopeClause` now lives
 * INSIDE `boardWhereClause`, unconditionally. It was moved rather than dropped —
 * folding it into the shared clause is what keeps the board AND the converge
 * `displayed` set agreeing on residue, instead of only the board excluding it.
 */

// GET /api/workspaces - List all workspaces with stats
export async function GET(request: NextRequest) {
  const includeStats = request.nextUrl.searchParams.get('stats') === 'true';
  const includeArchived = request.nextUrl.searchParams.get('includeArchived') === 'true';

  try {
    const db = getDb();
    const activeCompanyId = resolveActiveCompanyId(db);
    const scope = boardWhereClause(activeCompanyId, { includeArchived });

    if (includeStats) {
      // WS22-d: does this database carry the roster marker yet (migration 189)?
      const hasAgentIsActive = (db.prepare('PRAGMA table_info(agents)').all() as { name: string }[])
        .some((c) => c.name === 'is_active');
      // Get workspaces + dept-head agent details in one query so the dashboard
      // can render the head's avatar/name without a per-row N+1 lookup.
      const workspaces = db.prepare(`
        SELECT w.*,
               a.name AS head_agent_name,
               a.avatar_emoji AS head_agent_avatar
          FROM workspaces w
          LEFT JOIN agents a ON a.id = w.head_agent_id
          ${scope.sql}
          ORDER BY w.sort_order ASC, w.name ASC
      `).all(...scope.params) as Array<Workspace & { head_agent_name: string | null; head_agent_avatar: string | null }>;

      assertBoardNotSilentlyEmpty(db, activeCompanyId, workspaces.length, { includeArchived });

      const stats: WorkspaceStats[] = workspaces.map(workspace => {
        // Get task counts by status. Z26/B1: soft-archived tasks are excluded —
        // the SAME registry `/api/tasks` reads by default (`archived_at IS NULL`,
        // "Board default: HIDE soft-archived tasks"). Counting them here made the
        // sidebar's open-task badge disagree with the board it links to, which is
        // the stale-count class this unit owns.
        const taskCounts = db.prepare(`
          SELECT status, COUNT(*) as count
          FROM tasks
          WHERE workspace_id = ? AND archived_at IS NULL
          GROUP BY status
        `).all(workspace.id) as { status: TaskStatus; count: number }[];

        const counts: WorkspaceStats['taskCounts'] = {
          backlog: 0,
          in_progress: 0,
          review: 0,
          blocked: 0,
          done: 0,
          total: 0
        };

        taskCounts.forEach(tc => {
          if (tc.status in counts) {
            (counts as Record<string, number>)[tc.status] = tc.count;
          }
          counts.total += tc.count;
        });

        // Get agent count. WS22-d: count only rows the roster gives us
        // (is_active = 1, migration 189); a pre-189 database has no such column.
        const agentCount = db.prepare(
          `SELECT COUNT(*) as count FROM agents WHERE workspace_id = ?${hasAgentIsActive ? ' AND is_active = 1' : ''}`,
        ).get(workspace.id) as { count: number };

        return {
          id: workspace.id,
          name: workspace.name,
          slug: workspace.slug,
          icon: workspace.icon,
          sort_order: workspace.sort_order,
          head_agent_id: workspace.head_agent_id ?? null,
          head_agent_name: workspace.head_agent_name ?? null,
          head_agent_avatar: workspace.head_agent_avatar ?? null,
          taskCounts: counts,
          agentCount: agentCount.count
        };
      });

      return NextResponse.json(stats);
    }

    const workspaces = db.prepare(`
      SELECT w.*,
             a.name AS head_agent_name,
             a.avatar_emoji AS head_agent_avatar
        FROM workspaces w
        LEFT JOIN agents a ON a.id = w.head_agent_id
        ${scope.sql}
        ORDER BY w.sort_order ASC, w.name ASC
    `).all(...scope.params) as unknown[];
    assertBoardNotSilentlyEmpty(db, activeCompanyId, workspaces.length, { includeArchived });
    return NextResponse.json(workspaces);
  } catch (error) {
    // A board scoped to zero rows while the tenant's rows are right there is the
    // one failure this route must NOT paper over: an empty 200 is what a client
    // sat looking at for a full session. Surface it, name it, and log the split.
    if (error instanceof BoardScopeError) {
      console.error('[GET /api/workspaces] refusing to render an empty board:', error.message);
      return NextResponse.json(
        {
          error: 'board_company_scope_owns_no_workspaces',
          message: error.message,
          activeCompanyId: error.activeCompanyId,
          activeWorkspacesByCompany: error.activeWorkspacesByCompany,
        },
        { status: 500 },
      );
    }
    console.error('Failed to fetch workspaces:', error);
    return NextResponse.json({ error: 'Failed to fetch workspaces' }, { status: 500 });
  }
}

// PUT /api/workspaces - Bulk reorder workspaces
export async function PUT(request: NextRequest) {
  try {
    const body = await request.json();
    const { order } = body as { order: string[] };

    if (!Array.isArray(order) || order.length === 0) {
      return NextResponse.json({ error: 'order must be a non-empty array of workspace IDs' }, { status: 400 });
    }

    const db = getDb();

    // Update sort_order for each workspace in the given order
    const stmt = db.prepare('UPDATE workspaces SET sort_order = ?, updated_at = datetime(\'now\') WHERE id = ?');
    const updateAll = db.transaction(() => {
      for (let i = 0; i < order.length; i++) {
        stmt.run(i + 1, order[i]);
      }
    });
    updateAll();

    // Return updated workspaces in new order
    const workspaces = db.prepare('SELECT * FROM workspaces ORDER BY sort_order ASC, name ASC').all();
    return NextResponse.json(workspaces);
  } catch (error) {
    console.error('Failed to reorder workspaces:', error);
    return NextResponse.json({ error: 'Failed to reorder workspaces' }, { status: 500 });
  }
}

// POST /api/workspaces - Create a new workspace
export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const { name, description, icon } = body;

    if (!name || typeof name !== 'string' || name.trim().length === 0) {
      return NextResponse.json({ error: 'Name is required' }, { status: 400 });
    }

    const db = getDb();
    const id = crypto.randomUUID();
    const slug = generateSlug(name);

    // Check if slug already exists
    const existing = db.prepare('SELECT id FROM workspaces WHERE slug = ?').get(slug);
    if (existing) {
      return NextResponse.json({ error: 'A workspace with this name already exists' }, { status: 400 });
    }

    // Get max sort_order and place new workspace at the end
    const maxOrder = db.prepare('SELECT MAX(sort_order) as max_order FROM workspaces').get() as { max_order: number | null };
    const nextOrder = (maxOrder.max_order || 0) + 10;

    db.prepare(`
      INSERT INTO workspaces (id, name, slug, description, icon, sort_order)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, name.trim(), slug, description || null, icon || '📁', nextOrder);

    const workspace = db.prepare('SELECT * FROM workspaces WHERE id = ?').get(id);
    return NextResponse.json(workspace, { status: 201 });
  } catch (error) {
    console.error('Failed to create workspace:', error);
    return NextResponse.json({ error: 'Failed to create workspace' }, { status: 500 });
  }
}
