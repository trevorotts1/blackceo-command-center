'use client';

import { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter } from 'next/navigation';
import { Plus, ChevronRight, ChevronLeft, Zap, ZapOff, Loader2, ArrowLeft } from 'lucide-react';
import { useMissionControl } from '@/lib/store';
import { unwrapAgents } from '@/lib/api-envelope';
import { acquireEventStream } from '@/hooks/useSSE';
import {
  DEPARTMENTS,
  GENERAL_DEPARTMENT,
  departmentOf,
  screenDepartmentOf,
  groupedDepartments,
  specialtiesOf,
  type DepartmentListing,
} from '@/lib/routing/department-groups';
import { canonicalDeptSlug } from '@/lib/routing/canonical-slug';

export const CUSTOM_TEAMS_LABEL = 'Your custom teams';

type FilterTab = 'all' | 'active' | 'idle';
/**
 * PRD Section 3.13: agent status states must include busy and degraded in
 * addition to standby, working, and offline. We aggregate the worst per
 * workspace and render the appropriate dot color and tooltip.
 */
type AgentStatus = 'standby' | 'working' | 'busy' | 'degraded' | 'offline';
type DepartmentStatus = 'active' | 'idle';

const AGENT_STATUS_STYLES: Record<AgentStatus, { dot: string; tooltip: string }> = {
  standby: { dot: 'bg-blue-500', tooltip: 'Idle, ready for tasks' },
  working: { dot: 'bg-emerald-500 animate-pulse', tooltip: 'Actively processing' },
  busy: { dot: 'bg-amber-500 animate-pulse', tooltip: 'High load, fully functional but strained' },
  degraded: { dot: 'bg-orange-500', tooltip: 'Some operations failing, intervention recommended' },
  offline: { dot: 'bg-gray-400', tooltip: 'Unreachable' },
};

/** Order from worst to best for aggregation across a workspace's agents. */
const STATUS_PRIORITY: AgentStatus[] = ['offline', 'degraded', 'busy', 'working', 'standby'];

function worstAgentStatus(statuses: AgentStatus[]): AgentStatus {
  for (const s of STATUS_PRIORITY) {
    if (statuses.includes(s)) return s;
  }
  return 'standby';
}

function normalizeAgentStatus(value: string | undefined | null): AgentStatus | null {
  if (
    value === 'standby' ||
    value === 'working' ||
    value === 'busy' ||
    value === 'degraded' ||
    value === 'offline'
  ) {
    return value;
  }
  return null;
}

interface Department {
  id: string;
  workspaceId: string;
  emoji: string;
  name: string;
  /** The box's canonical home column (migrations 182/183); '' = client team. */
  departmentGroup: string | null;
  /** Name of the department's head agent, or null if none is assigned. */
  headName: string | null;
  status: DepartmentStatus;
  agentStatus: AgentStatus;
  /** Open tasks: every task in the department whose status is not `done`. */
  openTaskCount: number;
}

/**
 * CORE-20 — the group header's head line: the department head's display name
 * from /api/departments (the roster entry its tasks would resolve to), else
 * "Head Of <label>". Pure so the header and the test agree on one rule.
 */
export function departmentHeadLabel(
  rows: { department?: string | null; headTitle?: string | null }[],
  departmentId: string,
  label: string,
): string {
  const name = rows.find((r) => r.department === departmentId)?.headTitle?.trim();
  return name || `Head Of ${label}`;
}

/** A canonical department and the sidebar entries whose identity it homes. */
export interface DepartmentGroup<T extends { id: string } = { id: string }> {
  id: string;
  label: string;
  items: T[];
}

/**
 * UI-05 — group sidebar entries by canonical home department.
 *
 * `screenDepartmentOf()` resolves each entry's slug to one of the ten departments
 * (CC-01); entries it cannot resolve are client-created identities and collect
 * under a final "Your custom teams" group. Groups follow the canonical
 * department order and only appear when they hold at least one entry.
 */
export function groupByDepartment<T extends { id: string }>(items: T[]): DepartmentGroup<T>[] {
  const buckets = new Map<string, T[]>();
  for (const item of items) {
    const department = screenDepartmentOf(canonicalDeptSlug(item.id));
    const bucket = buckets.get(department);
    if (bucket) bucket.push(item);
    else buckets.set(department, [item]);
  }

  const groups: DepartmentGroup<T>[] = DEPARTMENTS.filter((d) => buckets.has(d.id)).map((d) => ({
    id: d.id,
    label: d.label,
    items: buckets.get(d.id) ?? [],
  }));

  const custom = buckets.get('custom');
  if (custom && custom.length > 0) {
    groups.push({ id: 'custom', label: 'Your custom teams', items: custom });
  }
  return groups;
}

/**
 * R9-SIDEBAR — the ten canonical cards this rail lists, each with its
 * specialties inside, from the one WF-09 resolver. The rail shows all ten even
 * when a department has no workspace row yet, so a department is never
 * missing from the screen (master document section 2).
 */
export function sidebarDepartmentCards(): DepartmentListing[] {
  return groupedDepartments();
}

/* ================================================================== *
 * WS5 — the TWELVE top-level headings the rail renders: the ten
 * departments, General, then "Your custom teams". A specialty is never a
 * top-level heading; it sits under exactly one of the twelve.
 * ================================================================== */

export interface RailHeading {
  id: string;
  label: string;
  specialties: string[];
}

export function sidebarDepartmentHeadings(): RailHeading[] {
  return [
    ...groupedDepartments(),
    { id: GENERAL_DEPARTMENT.id, label: GENERAL_DEPARTMENT.label, specialties: specialtiesOf(GENERAL_DEPARTMENT.id) },
    { id: 'custom', label: CUSTOM_TEAMS_LABEL, specialties: [] },
  ];
}

/** Exactly the twelve top-level labels, in screen order. */
export function sidebarHeadingLabels(): string[] {
  return sidebarDepartmentHeadings().map((h) => h.label);
}

/**
 * WS5 — group rail entries under the TWELVE headings, in screen order. An
 * entry's own `department_group` wins when it names one of the eleven
 * departments (that column is the box's canonical answer after migration
 * 182/183); an EMPTY department_group row is a client-created team and lands
 * under "Your custom teams" — reported by `emptyGroupIds`, never dropped. A
 * row with no group falls back to the slug resolver (older rows).
 */
export function groupItemsByHeading<T extends { id: string; department_group?: string | null }>(
  items: T[],
): { heading: RailHeading; items: T[]; emptyGroupIds: string[] }[] {
  const headingIds = new Set(sidebarDepartmentHeadings().map((h) => h.id));
  // `custom` is a heading but not a department the slug resolver can name.
  const departmentIds = new Set([...headingIds].filter((id) => id !== 'custom'));
  const buckets = new Map<string, T[]>();
  const emptyGroupIds: string[] = [];
  for (const item of items) {
    const raw = item.department_group;
    const group = (raw ?? '').trim().toLowerCase();
    let home: string;
    if (raw !== null && raw !== undefined && group === '') {
      // An explicitly EMPTY department_group row is a client-created team: it is
      // shown under Your custom teams and REPORTED, never dropped — whatever its
      // slug happens to be.
      home = 'custom';
      emptyGroupIds.push(item.id);
    } else if (group) {
      // Z26/B4 — a group naming a DEPARTMENT wins outright (it is the column's
      // canonical answer). Only when it names something else do we ask the one
      // shared resolver, so a SPECIALTY kept as a group value (`video`,
      // `presentations`, `podcast`) keeps its logical home inside Creative &
      // Media instead of falling to Your custom teams. An identity the resolver
      // cannot place stays custom, exactly as before. (Order matters: the
      // resolver's table is keyed by specialty, so a department id must be
      // matched first or it would resolve to `custom`.)
      if (departmentIds.has(group)) {
        home = group;
      } else {
        const resolved = departmentOf(group);
        home = departmentIds.has(resolved) ? resolved : 'custom';
      }
    } else {
      // Older payloads carry no department_group column at all: the slug
      // resolver keeps today's behaviour.
      const resolved = departmentOf(canonicalDeptSlug(item.id));
      home = departmentIds.has(resolved) ? resolved : 'custom';
    }
    const bucket = buckets.get(home);
    if (bucket) bucket.push(item);
    else buckets.set(home, [item]);
  }
  return sidebarDepartmentHeadings().map((heading) => ({
    heading,
    items: buckets.get(heading.id) ?? [],
    emptyGroupIds: heading.id === 'custom' ? emptyGroupIds : [],
  }));
}


/**
 * The roster's agent count from a `/api/departments` payload — the configured
 * roster's size (`openclaw.json` `agents.entries` / `agents.list`; see the
 * route's `rosterAgentCount`). null when the payload does not declare it, so
 * the screen shows no number rather than a wrong one.
 *
 * NEVER the `GET /api/agents` row count: that table also holds the specialty
 * rows a consolidated box folds away (414 on the operator Mac against a
 * 15-agent roster — cc-agent-count-dedupe-scope.test.ts documents the same
 * defect class). A number that is not the roster's is worse than no number.
 */
export function rosterAgentCount(departmentsPayload: unknown): number | null {
  const declared = (departmentsPayload as { roster_agent_count?: unknown } | null | undefined)
    ?.roster_agent_count;
  if (typeof declared === 'number' && Number.isSafeInteger(declared) && declared > 0) return declared;
  return null;
}

interface AgentsSidebarProps {
  workspaceId?: string;
  isOpen?: boolean;
  onClose?: () => void;
  /**
   * When true, selecting a department NAVIGATES to that department's Focus
   * View (/workspace/<slug>) instead of mutating the in-place filter. Used by
   * /tasks/all so a sidebar click deterministically opens the focused board
   * (the cross-department board ignores selectedDepartment, so an in-place
   * filter would silently do nothing).
   */
  navigateOnSelect?: boolean;
  /**
   * When set, the rail renders in FOCUS mode: instead of the full
   * all-departments list it shows a minimal focused context (a back-to-all
   * affordance + the single current department) so the Kanban board has the
   * stage to itself. The value is the slug of the focused department.
   */
  focusSlug?: string;
}

export function AgentsSidebar({ workspaceId, isOpen = false, onClose, navigateOnSelect = false, focusSlug }: AgentsSidebarProps) {
  const router = useRouter();
  const { agentOpenClawSessions, selectedDepartment, setSelectedDepartment } = useMissionControl();
  const [filter, setFilter] = useState<FilterTab>('all');
  const [connectingAgentId, setConnectingAgentId] = useState<string | null>(null);
  const [activeSubAgents, setActiveSubAgents] = useState(0);
  const [isMinimized, setIsMinimized] = useState(false);
  const [departments, setDepartments] = useState<Department[]>([]);

  const toggleMinimize = () => setIsMinimized(!isMinimized);

  // Selecting a department: in /tasks/all we navigate to the Focus View so
  // the click is deterministic; elsewhere we keep the legacy in-place filter.
  const handleSelectDepartment = useCallback(
    (slug: string) => {
      if (navigateOnSelect) {
        router.push(`/workspace/${slug}`);
        onClose?.();
        return;
      }
      setSelectedDepartment(slug);
    },
    [navigateOnSelect, router, onClose, setSelectedDepartment],
  );

  // Z26/B2 — ONE coalesced refresh for the whole rail. Every displayed count
  // (per-department open tasks, roster badge, head lines, sub-agent count) is
  // derived from the same pass, so a mounted page can never show one number
  // updated and another stale. Triggers reuse the channels this app already
  // has: the shared SSE stream (task/agent deltas and the HQ invalidation
  // event), tab focus/visibility, and a visible-tab backstop interval. Nothing
  // polls in a hidden tab.
  //
  // Stale responses are discarded by generation: a fetch that lands after a
  // newer one started (rapid company switch, reconnect storm) writes nothing.
  const [headRows, setHeadRows] = useState<{ department?: string | null; headTitle?: string | null }[]>([]);
  const [rosterCount, setRosterCount] = useState<number | null>(null);
  const refreshSeq = useRef(0);
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadDepartments = useCallback(async () => {
    const seq = ++refreshSeq.current;
    const current = () => seq === refreshSeq.current;
    // Each endpoint is isolated: a failing one leaves its own count on the last
    // good value instead of blanking the whole rail (the fail-EMPTY class).
    const getJson = async (url: string): Promise<unknown> => {
      try {
        const res = await fetch(url, { cache: 'no-store' });
        return res.ok ? await res.json() : null;
      } catch {
        return null;
      }
    };
    try {
      const [wsBody, sessionBody, deptBody] = await Promise.all([
        // ?stats=true adds taskCounts per workspace (same scope, same head_agent_name join).
        getJson('/api/workspaces?stats=true'),
        getJson('/api/openclaw/sessions?session_type=subagent&status=active'),
        // ponytail: literal fetch kept — warm-list lock greps this exact token; shortcut: duplicates getJson try/catch, upgrade adds: teach lock to accept getJson(
        (async () => { try { const r = await fetch('/api/departments', { cache: 'no-store' }); return r.ok ? await r.json() : null; } catch { return null; } })(),
      ]);
      if (!current()) return; // a newer refresh (company switch / reconnect) owns the screen now

      if (Array.isArray(sessionBody)) setActiveSubAgents(sessionBody.length);

      if (deptBody) {
        const body = deptBody as { departments?: unknown };
        if (Array.isArray(body.departments)) {
          setHeadRows(body.departments as { department?: string | null; headTitle?: string | null }[]);
        }
        setRosterCount(rosterAgentCount(deptBody));
      }

      const workspaces = wsBody;
      if (!Array.isArray(workspaces)) return;

      const enriched = await Promise.all(
        workspaces.map(
          async (ws: { id: string; name: string; icon?: string; slug: string; department_group?: string | null; head_agent_name?: string | null; taskCounts?: { total?: number; done?: number } }) => {
            let agentStatus: AgentStatus = 'standby';
            try {
              const ar = await fetch(
                `/api/agents?workspace_id=${encodeURIComponent(ws.id)}`,
                { cache: 'no-store' }
              );
              if (ar.ok) {
                const agents = unwrapAgents<{ status?: string }>(await ar.json());
                if (agents.length > 0) {
                  const statuses = agents
                    .map((a) => normalizeAgentStatus(a.status))
                    .filter((s): s is AgentStatus => !!s);
                  if (statuses.length > 0) {
                    agentStatus = worstAgentStatus(statuses);
                  }
                }
              }
            } catch {
              // Non-fatal: leave at standby.
            }
            const deptStatus: DepartmentStatus =
              agentStatus === 'working' || agentStatus === 'busy' || agentStatus === 'degraded'
                ? 'active'
                : 'idle';
            return {
              id: ws.slug || ws.id,
              workspaceId: ws.id,
              emoji: ws.icon || '📁',
              name: ws.name,
              // Use the department's assigned head agent name. The /api/workspaces
              // response already includes head_agent_name via a LEFT JOIN on
              // workspaces.head_agent_id → agents.name (migration 028). Store null
              // if unset — the render layer shows "—" rather than repeating the
              // department name.
              headName: ws.head_agent_name || null,
              departmentGroup: ws.department_group ?? null,
              status: deptStatus,
              agentStatus,
              openTaskCount: Math.max(0, (ws.taskCounts?.total ?? 0) - (ws.taskCounts?.done ?? 0)),
            } as Department;
          }
        )
      );
      if (!current()) return;
      // Hard UI guarantee: hoist the CEO / master-orchestrator department to
      // the FRONT of the rail so it always renders first, regardless of
      // stored sort_order or drag-reorder history.  The canonical CEO slug is
      // `master-orchestrator`; legacy slugs `ceo` / `dept-ceo` and name
      // variants `ceo` / `master orchestrator` are also matched (fleet-wide
      // fix — previous code only matched `ceo` / `dept-ceo`, so every
      // canonical `master-orchestrator` workspace never hoisted).
      //
      // Additionally, PIN `general-task` ("General Tasks") to the BOTTOM so
      // the board always reads: CEO first … operational depts … General Tasks.
      //
      // Implementation:
      //   1. Extract the CEO item (may be absent on fresh/unseeded installs).
      //   2. Extract the General Tasks item (may be absent).
      //   3. Sandwich remaining depts between them.
      const isCeoItem = (d: Department): boolean => {
        const slug = (d.id || '').toLowerCase();
        const name = (d.name || '').toLowerCase();
        return (
          slug === 'master-orchestrator' ||
          slug === 'ceo' ||
          slug === 'dept-ceo' ||
          name === 'master orchestrator' ||
          name === 'ceo'
        );
      };
      const isGeneralTaskItem = (d: Department): boolean => {
        const slug = (d.id || '').toLowerCase();
        const name = (d.name || '').toLowerCase();
        return slug === 'general-task' || name === 'general tasks' || name === 'general task';
      };

      const ceoItem = enriched.find(isCeoItem);
      const generalTaskItem = enriched.find(isGeneralTaskItem);
      const middle = enriched.filter((d) => !isCeoItem(d) && !isGeneralTaskItem(d));

      const ordered = [
        ...(ceoItem ? [ceoItem] : []),
        ...middle,
        ...(generalTaskItem ? [generalTaskItem] : []),
      ];

      setDepartments(ordered);
    } catch {
      // Fall back silently to the last good list.
    }
  }, []);

  /** Coalesce every trigger into at most one refresh per ~250 ms window. */
  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current) return;
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      void loadDepartments();
    }, 250);
  }, [loadDepartments]);

  useEffect(() => {
    // Captured once: the effect's cleanup must invalidate the generation this
    // mount owns, not whatever the ref happens to hold at teardown.
    const generation = refreshSeq;
    // Microtask, not a synchronous effect-body call: the first load lands as
    // soon as the component commits without cascading a render inside the effect.
    queueMicrotask(() => void loadDepartments());

    // The app's existing invalidation channel: the shared, ref-counted SSE
    // stream. Board/agent deltas move the counts this rail prints; hq_changed
    // is the content-free company-scoped invalidation (migration completion,
    // roster conversion) — both simply ask for one refresh.
    const release = acquireEventStream(
      '/api/events/stream',
      (event) => {
        switch (event.type) {
          case 'task_created':
          case 'task_updated':
          case 'task_deleted':
          case 'agent_spawned':
          case 'agent_completed':
          case 'hq_changed':
            scheduleRefresh();
            break;
          default:
            break;
        }
      },
      {
        // A genuine RE-open means deltas fired while the stream was down, so the
        // counts on screen may already be wrong: refresh once on reconnect.
        onOpen: ({ reopened }) => {
          if (reopened) scheduleRefresh();
        },
      },
    );

    // A tab that comes back into view (or regains focus) may have missed
    // events while it was away: refresh once on return, never on a timer.
    const onVisible = () => {
      if (document.visibilityState === 'visible') scheduleRefresh();
    };
    const onFocus = () => scheduleRefresh();
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onFocus);

    // Backstop only: one refresh per interval, and only while the tab is
    // visible (see scheduleRefresh's own hidden-tab guard).
    const interval = setInterval(() => {
      if (document.visibilityState === 'visible') void loadDepartments();
    }, 30000);

    return () => {
      // Bump the generation so any in-flight response is discarded, then
      // detach every listener and timer this effect installed.
      generation.current++;
      release();
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onFocus);
      clearInterval(interval);
      if (refreshTimer.current) {
        clearTimeout(refreshTimer.current);
        refreshTimer.current = null;
      }
    };
  }, [loadDepartments, scheduleRefresh]);

  const filteredDepartments = departments.filter((dept) => {
    if (filter === 'all') return true;
    return dept.status === filter;
  });

  // WS5: the TWELVE top-level headings (ten departments, General, Your custom
  // teams). Each specialty sits under exactly one; an empty department_group
  // row is shown under Your custom teams and reported, never dropped.
  const headingGroups = groupItemsByHeading(
    filteredDepartments.map((d) => ({
      id: d.id,
      department_group: d.departmentGroup,
      dept: d,
    })),
  );
  const railGroups: {
    id: string;
    label: string;
    items: Department[];
    specialties?: string[];
    head: string;
  }[] = headingGroups.map(({ heading, items }) => ({
    id: heading.id,
    label: heading.label,
    specialties: heading.specialties,
    items: items.map((i) => i.dept),
    head:
      heading.id === 'custom'
        ? ''
        : (headRows.find((r) => r.department === heading.id)?.headTitle?.trim() ||
          `Head Of ${heading.label}`),
  }));

  // The header badge is the ROSTER's agent count, never the specialty count.
  const headerCount = rosterCount ?? null;

  const getStatusBadge = (status: DepartmentStatus) => {
    const styles = {
      active: 'status-active',
      idle: 'status-idle',
    };
    return styles[status] || 'status-idle';
  };

  const dotClassFor = (dept: Department, isSelected: boolean): string => {
    if (isSelected) return 'bg-brand-500';
    return AGENT_STATUS_STYLES[dept.agentStatus].dot;
  };

  // ── Focus mode rail ───────────────────────────────────────────────────────
  // In a single-department Focus View we deliberately do NOT render the full
  // all-departments list (that crowded the board and let the user wander out of
  // focus). Instead the rail is a minimal focused context: an obvious
  // "Back to All Departments" affordance + the one department in focus.
  if (focusSlug) {
    const current = departments.find((d) => d.id === focusSlug);
    return (
      <>
      {/* Mobile drawer scrim (v4.66.0): below lg the rail is an overlay
          drawer toggled from the Header hamburger — it used to render inline
          full-width and push the whole board below the fold. */}
      {isOpen && (
        <div
          className="fixed inset-0 z-40 bg-black/30 lg:hidden"
          aria-hidden="true"
          onClick={onClose}
        />
      )}
      <aside
        className={`bg-white border-r border-gray-200 flex-col transition-all duration-300 ease-in-out ${
          isOpen
            ? 'flex fixed inset-y-0 left-0 z-50 w-80 max-w-[85vw] shadow-2xl lg:static lg:z-auto lg:shadow-none'
            : 'hidden lg:flex'
        } ${isMinimized ? 'lg:w-12' : 'lg:w-72'}`}
        aria-label="Department focus rail"
      >
        <div className="p-3 border-b border-gray-100 flex items-center">
          <button
            onClick={toggleMinimize}
            className="p-1 rounded hover:bg-gray-100 text-gray-500 hover:text-gray-700 transition-colors"
            aria-label={isMinimized ? 'Expand focus rail' : 'Minimize focus rail'}
          >
            {isMinimized ? <ChevronRight className="w-4 h-4" /> : <ChevronLeft className="w-4 h-4" />}
          </button>
          {!isMinimized && <span className="text-sm font-semibold text-gray-900 ml-1">Focus</span>}
        </div>

        <div className="flex-1 overflow-y-auto p-2 space-y-2">
          {/* Back to All Departments — always available so the user is never stuck */}
          <button
            onClick={() => router.push('/tasks/all')}
            className={`w-full rounded-lg transition-colors text-left hover:bg-gray-50 ${
              isMinimized ? 'flex justify-center py-2' : ''
            }`}
            aria-label="Back to All Departments"
            title="Back to All Departments"
          >
            {isMinimized ? (
              <ArrowLeft className="w-4 h-4 text-gray-500" />
            ) : (
              <div className="flex items-center gap-2 p-2.5 text-gray-600">
                <ArrowLeft className="w-4 h-4 shrink-0" />
                <span className="text-sm font-medium">All Departments</span>
              </div>
            )}
          </button>

          {!isMinimized && <div className="border-t border-gray-100 my-1" />}

          {/* The single department in focus */}
          {!isMinimized && (
            <div className="w-full rounded-lg bg-brand-50 border border-brand-200 ring-1 ring-brand-200">
              <div className="flex items-center gap-3 p-2.5">
                <div className="text-2xl relative">
                  {current?.emoji || '📁'}
                  {current && (
                    <span
                      className={`absolute -bottom-1 -right-1 w-3 h-3 rounded-full border-2 border-white ${dotClassFor(current, true)}`}
                    />
                  )}
                </div>
                <div className="flex-1 min-w-0">
                  <div className="font-medium text-sm truncate text-brand-900">
                    {current?.name || focusSlug}
                  </div>
                  <div className="text-sm truncate text-brand-600">In focus</div>
                </div>
                <span className="w-2 h-2 rounded-full bg-brand-500" />
              </div>
            </div>
          )}
          {isMinimized && (
            <div className="flex justify-center py-2" title={current?.name || focusSlug}>
              <span className="text-2xl">{current?.emoji || '📁'}</span>
            </div>
          )}
        </div>
      </aside>
      </>
    );
  }

  return (
    <>
    {/* Mobile drawer scrim — see focus-mode note above (v4.66.0). */}
    {isOpen && (
      <div
        className="fixed inset-0 z-40 bg-black/30 lg:hidden"
        aria-hidden="true"
        onClick={onClose}
      />
    )}
    <aside
      className={`bg-white border-r border-gray-200 flex-col transition-all duration-300 ease-in-out ${
        isOpen
          ? 'flex fixed inset-y-0 left-0 z-50 w-80 max-w-[85vw] shadow-2xl lg:static lg:z-auto lg:shadow-none'
          : 'hidden lg:flex'
      } ${isMinimized ? 'lg:w-12' : 'lg:w-72'}`}
      aria-label="All departments navigation"
    >
      {/* Header */}
      <div className="p-3 border-b border-gray-100">
        <div className="flex items-center">
          <button
            onClick={toggleMinimize}
            className="p-1 rounded hover:bg-gray-100 text-gray-500 hover:text-gray-700 transition-colors"
            aria-label={isMinimized ? 'Expand departments' : 'Minimize departments'}
          >
            {isMinimized ? (
              <ChevronRight className="w-4 h-4" />
            ) : (
              <ChevronLeft className="w-4 h-4" />
            )}
          </button>
          {!isMinimized && (
            <>
              <span className="text-sm font-semibold text-gray-900 ml-1">Departments</span>
              {headerCount !== null && (
                <span
                  data-testid="dept-roster-count"
                  title={`${headerCount} agent${headerCount === 1 ? '' : 's'} in the roster`}
                  className="bg-gray-100 text-gray-600 text-xs px-2 py-0.5 rounded-full ml-2 font-medium"
                >
                  {headerCount}
                </span>
              )}
            </>
          )}
        </div>

        {!isMinimized && (
          <>
            {/* Active Sub-Agents Counter */}
            {activeSubAgents > 0 && (
              <div className="mb-3 mt-3 px-3 py-2 bg-emerald-50 border border-emerald-200 rounded-lg">
                <div className="flex items-center gap-2 text-sm">
                  <span className="text-emerald-500">●</span>
                  <span className="text-gray-700">Active Sub-Agents:</span>
                  <span className="font-semibold text-emerald-600">{activeSubAgents}</span>
                </div>
              </div>
            )}

            {/* Filter Tabs */}
            <div className="flex gap-1 mt-3">
              {(['all', 'active', 'idle'] as FilterTab[]).map((tab) => (
                <button
                  key={tab}
                  onClick={() => setFilter(tab)}
                  className={`px-3 py-1.5 text-sm rounded-md font-medium transition-colors ${
                    filter === tab
                      ? 'bg-brand-600 text-white'
                      : 'text-gray-600 hover:bg-gray-100 hover:text-gray-900'
                  }`}
                >
                  {tab.toUpperCase()}
                </button>
              ))}
            </div>
          </>
        )}
      </div>

      {/* Department List */}
      <div className="flex-1 overflow-y-auto p-2 space-y-1">
        {/* All Departments Option */}
        {!isMinimized && (
          <button
            onClick={() => setSelectedDepartment(null)}
            className={`w-full rounded-lg transition-colors text-left ${
              selectedDepartment === null
                ? 'bg-brand-50 border border-brand-200 ring-1 ring-brand-200'
                : 'hover:bg-gray-50'
            }`}
          >
            <div className="flex items-center gap-3 p-2.5">
              <div className="text-2xl">🏢</div>
              <div className="flex-1 min-w-0">
                <div className={`font-medium text-sm truncate ${
                  selectedDepartment === null ? 'text-brand-900' : 'text-gray-900'
                }`}>
                  All Departments
                </div>
                <div className={`text-sm truncate ${
                  selectedDepartment === null ? 'text-brand-600' : 'text-gray-500'
                }`}>
                  View all tasks
                </div>
              </div>
              {selectedDepartment === null && (
                <span className="w-2 h-2 rounded-full bg-brand-500" />
              )}
            </div>
          </button>
        )}

        {/* Divider */}
        {!isMinimized && <div className="border-t border-gray-100 my-2" />}

        {railGroups.map((group) => (
          <div key={group.id} data-testid={`dept-group-${group.id}`}>
            {!isMinimized && (
              <>
                <div className="px-2.5 pt-3 pb-1 text-xs font-semibold uppercase tracking-wide text-gray-400">
                  {group.label}
                </div>
                {group.id !== 'custom' && (
                  <div
                    data-testid={`dept-head-${group.id}`}
                    className="px-2.5 pb-1 text-[11px] leading-snug text-gray-400"
                  >
                    {group.head || departmentHeadLabel(headRows, group.id, group.label)}
                  </div>
                )}
                {group.specialties && (
                  <div
                    data-testid={`dept-specialties-${group.id}`}
                    className="px-2.5 pb-1 text-[11px] leading-snug text-gray-400"
                  >
                    {group.specialties.join(' · ')}
                  </div>
                )}
              </>
            )}
            {!isMinimized && group.specialties && group.items.length === 0 && (
              <div className="px-2.5 py-1.5 text-xs text-gray-300">No workspaces yet</div>
            )}
            {group.items.map((dept) => {
          const isSelected = selectedDepartment === dept.id;

          if (isMinimized) {
            // Minimized view - just emoji
            return (
              <button
                key={dept.id}
                onClick={() => handleSelectDepartment(dept.id)}
                className={`flex justify-center py-2 w-full ${
                  isSelected ? 'bg-brand-50 rounded-lg' : ''
                }`}
              >
                <div
                  className="relative group"
                  title={`${dept.name} - ${AGENT_STATUS_STYLES[dept.agentStatus].tooltip}`}
                >
                  <span className="text-2xl">{dept.emoji}</span>
                  {/* Status indicator - reflects worst agent status (PRD 3.13) */}
                  <span
                    className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full border-2 border-white ${dotClassFor(dept, isSelected)}`}
                  />
                  {/* Tooltip */}
                  <div className="absolute left-full ml-2 top-1/2 -translate-y-1/2 px-2 py-1 bg-gray-900 text-white text-xs rounded opacity-0 group-hover:opacity-100 pointer-events-none whitespace-nowrap z-50 shadow-lg">
                    {dept.name}
                  </div>
                </div>
              </button>
            );
          }

          // Expanded view - full department card
          return (
            <button
              key={dept.id}
              onClick={() => handleSelectDepartment(dept.id)}
              className={`w-full rounded-lg transition-colors text-left ${
                isSelected
                  ? 'bg-brand-50 border border-brand-200 ring-1 ring-brand-200'
                  : 'hover:bg-gray-50'
              }`}
            >
              <div
                className="flex items-center gap-3 p-2.5"
                title={AGENT_STATUS_STYLES[dept.agentStatus].tooltip}
              >
                {/* Emoji */}
                <div className="text-2xl relative">
                  {dept.emoji}
                  <span
                    className={`absolute -bottom-1 -right-1 w-3 h-3 rounded-full border-2 border-white ${dotClassFor(dept, isSelected)}`}
                  />
                </div>

                {/* Info */}
                <div className="flex-1 min-w-0">
                  <div className={`font-medium text-sm truncate ${
                    isSelected ? 'text-brand-900' : 'text-gray-900'
                  }`}>
                    {dept.name}
                  </div>
                  <div className={`text-sm truncate ${
                    isSelected ? 'text-brand-600' : 'text-gray-500'
                  }`}>
                    {dept.headName ?? '—'}
                  </div>
                </div>

                {/* Open-task count badge (tasks not in `done`) */}
                <span
                  data-testid={`dept-task-count-${dept.id}`}
                  title={`${dept.openTaskCount} open task${dept.openTaskCount === 1 ? '' : 's'}`}
                  aria-label={`${dept.openTaskCount} open task${dept.openTaskCount === 1 ? '' : 's'}`}
                  className="bg-gray-100 text-gray-700 text-xs px-2 py-0.5 rounded-full font-semibold tabular-nums"
                >
                  {dept.openTaskCount}
                </span>

                {/* Status or Selected indicator */}
                {isSelected ? (
                  <span className="w-2 h-2 rounded-full bg-brand-500" />
                ) : (
                  <span
                    className={`text-xs px-2 py-0.5 rounded-full font-medium uppercase ${getStatusBadge(
                      dept.status
                    )}`}
                  >
                    {dept.status}
                  </span>
                )}
              </div>
            </button>
          );
            })}
            {/* F-21 — the minimized rail still lists a department with no
                workspace yet, but there is nothing to open: it renders as a
                non-clickable label with a tooltip so it can never navigate to
                a missing /workspace/<department-id>. */}
            {isMinimized && group.specialties && group.items.length === 0 && (
              <div
                key={`${group.id}-empty`}
                className="flex justify-center py-2 w-full cursor-default opacity-60"
                title={`${group.label} — no workspace yet. ${group.specialties.join(' · ')}`}
                aria-label={`${group.label} — no workspace yet`}
                data-testid={`dept-empty-${group.id}`}
              >
                <span className="text-2xl" aria-hidden="true">🏢</span>
              </div>
            )}
          </div>
        ))}
      </div>
    </aside>
    </>
  );
}
