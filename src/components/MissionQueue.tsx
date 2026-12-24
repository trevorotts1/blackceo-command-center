'use client';

import Link from 'next/link';
import { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import { Plus, GripVertical, Eye, AlertTriangle, ChevronLeft, ChevronRight, Search, Inbox as InboxIcon, CheckSquare, Square, Archive, ArrowRight, UserPlus, XCircle } from 'lucide-react';
import { useMissionControl } from '@/lib/store';
import { ErrorState } from './podcast/states';
import { X } from 'lucide-react';
import { triggerAutoDispatch, shouldTriggerAutoDispatch } from '@/lib/auto-dispatch';
import type { Task, TaskStatus, BugTicket, BugStatus, LifecycleCard } from '@/lib/types';
import { TaskModal } from './TaskModal';
import { needsPlanningAnswer } from '@/lib/board/planning-chip';
import { AUDIENCE_ASK_TEXT, isOwnerQuestion, writtenForLabel, writtenForChipLabel } from '@/lib/board/audience-chip';
import { MarketingPublishButton } from './MarketingPublishButton';
import PhaseStepper from './PhaseStepper';
import { PersonaSlotChips, PersonaScopeChips, CommsAudienceChip, humanize } from './kanban/TaskCard';
import { AnthologyCardFace } from './anthology/AnthologyCardFace';
import { isAnthologyTask } from './anthology/anthology-card';
import { FunnelCardLink } from './kanban/FunnelCardLink';
import { DramaRunCard } from './kanban/DramaRunCard';
import { RUN_COLUMNS, runColumnOf } from './kanban/run-columns';
import { BoardToastStack, type BoardToastMessage } from './kanban/BoardToast';
import { BlockTaskModal, type BlockTaskDetails } from './kanban/BlockTaskModal';
import { MoveTaskMenu } from './kanban/MoveTaskMenu';
import { StatusPill } from './kanban/StatusPill';
import { AD_TO_TEXT_BOARD_SOURCE, engineOwnedWaitingLabel } from '@/lib/board-sources';
import { BlockedPanel } from './kanban/BlockedPanel';
// WI-15b (D1 Option B — NESTED subtasks): the parent+children card replaces
// flat TaskCard rendering for the presentations department.
import PresentationParentCard from './PresentationParentCard';
import { formatDistanceToNow } from 'date-fns';
import {
  BACKLOG_COLUMN_LABEL,
  TODO_COLUMN_LABEL,
  BACKLOG_COLUMN_SUBTITLE,
  COLUMN_HELP_TEXT,
  triadMissingFields,
  triadMissingPillText,
} from '@/lib/board-labels';
import { visibleRange, thumbMetrics, trackClickToScrollLeft, hasOverflow } from '@/lib/board/kanban-scroll';
import { taskToColumnId, columnIdToStatus, STALE_COLUMN_ID } from '@/lib/board-projection';
import { canonicalDeptFromAnyLabel, canonicalDeptSlug } from '@/lib/routing/canonical-slug';
import {
  screenDepartmentOf,
  DEPARTMENTS,
  groupedDepartments,
  type DepartmentListing,
} from '@/lib/routing/department-groups';

// Board kind: 'task' renders the existing 7-column task board (unchanged);
// 'bug' renders the 7-lane Bugs Department board backed by /api/bugs.
type BoardKind = 'task' | 'bug';

interface MissionQueueProps {
  workspaceId?: string;
  departmentFilter?: string | null;
  /** Selects the column preset. Defaults to 'task' so all existing workspaces are unaffected. */
  boardKind?: BoardKind;
  /** Error message from the parent page's data fetch — surfaced above the columns. */
  loadError?: string | null;
  /** Retry callback wired to the parent page's loadData(). */
  onRetry?: () => void;
  /** "Tasks Due" filter window in days. Defaults to 7 (matching the prior hardcoded value).
   *  Can be overridden per-board or read from board-slas.json per-department. */
  dueDateWindowDays?: number;
  /** F-20 — what the ten-department strip does. 'filter' (default) makes each
   *  card a control that scopes a cross-department board. 'labels' renders the
   *  same ten cards as plain (non-clickable) labels, for a board that is
   *  already scoped by the route. */
  departmentCards?: 'filter' | 'labels';
}

// ── Lean Kanban board model (Trevor-approved) ──────────────────────────────
//
// Columns:  Backlog -> To-Do -> In Progress -> Review / QC -> Done
// Side-state: Blocked (not a stage in the flow -- a transient exception)
//
// Internal pipeline statuses that are NOT separate board columns:
//   assigned, pending_dispatch  -> bucket into To-Do (routed-not-started)
//   inbox, planning             -> bucket into To-Do (groomed-but-not-started)
//   testing                     -> bucket into Review/QC (dev/web-dev sub-state)
//
// Gate rules:
//   Backlog -> To-Do: Triad Rule (description + SOP + persona required)
//   Review / QC:     QC-agent auto-scorer fires on entry (src/lib/qc-scorer.ts)
//                    >=8.5 -> auto-approve to Done; <8.5 -> kick back to In Progress
//
// TaskStatus enum still has all underlying statuses (inbox, planning, assigned,
// pending_dispatch, testing) -- they're just not visible as separate board columns.
// This is intentionally a UI/column-mapping change, not a schema change.
//
// BOARD_PRESETS drives the config-driven column set (T3-001).
// The 'task' preset is the original 7 columns verbatim.
// The 'bug' preset renders the 7-lane Bugs Department board.
// All existing task board code paths are gated behind boardKind === 'task' (the default).

type ColumnDef = { id: string; label: string; gradient: string; tooltip?: string; maxWip?: number };

// sessionStorage flag: once the user has scrolled the board (or clicked a
// chevron / navigator pill) the attention pulse on the chevrons stops for good.
const SCROLL_HINT_KEY = 'bcc-kanban-scroll-hint-done';

// ── Column tooltips (v4.44.0) ─────────────────────────────────────────────
// Each column carries a tooltip string (rendered via the `title` attribute on
// the column-header pill) that explains what the column means, what gate
// controls entry, and what the owner should do when work piles up there.
// P2-01 — labels renamed (client confusion was the naming, not the
// mechanism — both columns stay, each still encodes the real server-enforced
// Triad Rule gate). BACKLOG_COLUMN_SUBTITLE is the operator's verbatim
// hover copy for "Being Prepared"; see src/lib/board-labels.ts.
const COLUMN_TOOLTIPS: Record<string, string> = {
  backlog: BACKLOG_COLUMN_SUBTITLE,
  todo: COLUMN_HELP_TEXT.todo,
  in_progress: COLUMN_HELP_TEXT.in_progress,
  review: COLUMN_HELP_TEXT.review,
  blocked: COLUMN_HELP_TEXT.blocked,
  stale: COLUMN_HELP_TEXT.stale,
  done: COLUMN_HELP_TEXT.done,
};

// CC-035 — what an empty column says. Plain English, never "No tasks".
const COLUMN_EMPTY_TEXT: Record<string, string> = {
  backlog: 'Nothing waiting. New requests land here first.',
  todo: 'Nothing queued.',
  in_progress: 'No one is working on a task right now.',
  review: 'Nothing is being checked.',
  blocked: "Nothing is stuck. That's good.",
  done: 'Finished tasks will appear here.',
};

const BOARD_PRESETS: Record<BoardKind | 'run', ColumnDef[]> = {
  task: [
    { id: 'backlog',     label: BACKLOG_COLUMN_LABEL, gradient: 'column-pill-backlog',  tooltip: COLUMN_TOOLTIPS.backlog },
    { id: 'todo',        label: TODO_COLUMN_LABEL,    gradient: 'column-pill-backlog',  tooltip: COLUMN_TOOLTIPS.todo },
    { id: 'in_progress', label: 'In Progress', gradient: 'column-pill-progress', tooltip: COLUMN_TOOLTIPS.in_progress, maxWip: 5 },
    { id: 'review',      label: 'Review / QC', gradient: 'column-pill-review',   tooltip: COLUMN_TOOLTIPS.review,     maxWip: 8 },
    { id: 'blocked',     label: 'Blocked',     gradient: 'column-pill-blocked',  tooltip: COLUMN_TOOLTIPS.blocked },
    // PBB-073 / T-35 — the explicit attention lane. Read-only placement: it
    // holds cards the event stream can no longer prove (deleted source, stalled
    // stream, unknown event type), so a human sees them instead of trusting a
    // column they were silently left in.
    { id: STALE_COLUMN_ID, label: 'Needs a Look', gradient: 'column-pill-blocked', tooltip: COLUMN_TOOLTIPS.stale },
    { id: 'done',        label: 'Done',        gradient: 'column-pill-done',     tooltip: COLUMN_TOOLTIPS.done },
  ],
  bug: [
    { id: 'REPORTED',         label: 'Reported',         gradient: 'column-pill-backlog' },
    { id: 'TRIAGED',          label: 'Triaged',          gradient: 'column-pill-backlog' },
    { id: 'HEALING',          label: 'Healing',          gradient: 'column-pill-progress' },
    { id: 'VERIFYING',        label: 'Verifying',        gradient: 'column-pill-review' },
    { id: 'HEALED',           label: 'Healed',           gradient: 'column-pill-done' },
    { id: 'REGRESSION WATCH', label: 'Regression Watch', gradient: 'column-pill-review' },
    { id: 'CLOSED',           label: 'Closed',           gradient: 'column-pill-done' },
  ],
  // U23 — the task board's "Drama videos" view: one card per run, in the column it has reached.
  run: RUN_COLUMNS.map(({ slug, title }) => ({
    id: slug, label: title, gradient: slug === 'delivered' ? 'column-pill-done' : 'column-pill-progress',
  })),
};

/**
 * Returns whether a column has a WIP limit and has reached or exceeded it.
 * Columns without a maxWip are never at capacity.
 */
function isColumnAtCapacity(column: ColumnDef, taskCount: number): boolean {
  return typeof column.maxWip === 'number' && taskCount >= column.maxWip;
}

/**
 * Returns the per-column WIP label string for display in the column header.
 * Returns null when the column has no WIP limit — so the header pill stays
 * unchanged for columns like Backlog/Blocked/Done that have no limit.
 */
function wipLabel(column: ColumnDef, taskCount: number): string | null {
  if (typeof column.maxWip !== 'number') return null;
  return `${taskCount}/${column.maxWip}`;
}

// U45/C-14: taskToColumnId / columnIdToStatus (the six-column bucketing rule
// and its inverse) now live in src/lib/board-projection.ts — imported above
// — so the mapping is unit-tested (tests/unit/u45-c14-board-truth-regression.test.ts)
// without pulling this whole 'use client' component into the test's module
// graph. Logic and names are unchanged; this is a pure extraction.

// U038: EXPORTED for the same reason departmentNames already is — the comment
// at :136-147 calls this "a regression-testable, non-reimplemented surface."
// tests/unit/u038-board-department-label-coverage.test.ts asserts against THIS
// object; a test that re-declares the map proves only that the test is
// self-consistent.
export const departmentEmojis: Record<string, string> = {
  'ceo-com': '👔', 'ceo': '👔',
  'marketing': '📢',
  'sales': '💰',
  'billing': '💳',
  'customer-support': '🎧', 'support': '🎧',
  'legal-compliance': '⚖️', 'legal': '⚖️',
  'web-development': '🌐', 'webdev': '🌐',
  'app-development': '📱', 'appdev': '📱',
  'graphics': '🎨',
  'video-production': '🎬', 'video': '🎬',
  'audio-production': '🎙️', 'audio': '🎙️',
  'research': '🔬',
  'communications': '📣', 'comms': '📣',
  'crm': '📇',
  'openclaw-maintenance': '🦾', 'openclaw': '🦾',
  'social-media': '📱', 'social': '📱',
  'paid-advertisement': '🎯', 'paid-ads': '🎯',
  // U038 (audit E8): the three producer-engine workspaces. Each has a live
  // `workspaces` row, so each can put a card on this board; none had a label,
  // so each rendered the '🏢' fallback plus its raw department string (:1066).
  // Values are NOT invented — they are the live workspaces.icon for each row
  // (presentations 🖥️, podcast 🎙️, anthology 📚), which is also what
  // migration 113 seeds. 🎙️ intentionally duplicates audio-production's; the
  // row says 🎙️ and a duplicate emoji costs nothing.
  'presentations': '🖥️',
  'podcast': '🎙️',
  'anthology': '📚',
  'general-task': '🗂️', 'general': '🗂️',
};

// D-C2 / D8 — RATIFIED 2026-07-16 by the operator as REJECT (see
// ledgers/ratified-decisions-2026-07-16.md in trevorotts1/openclaw-onboarding):
// the catch-all's display name stays "General Task". Exported (not just used
// internally) so this exact board-rendering map is a regression-testable,
// non-reimplemented surface. The 'general-task' entry is the slug-vs-display-
// name split D-C2 concerns: departments.config.ts / workspaces.name drive
// OTHER surfaces (AgentsSidebar.tsx reads `d.name` from the DB), but the
// board HEADER (:510) and every card's department CHIP (:1055 below) read
// ONLY this hardcoded map — a DB-only rename without updating this value
// would produce a split-brain display, which is exactly why this stays a
// single exported source of truth even though D8 landed as "no rename".
export const departmentNames: Record<string, string> = {
  'ceo-com': 'CEO / COM',
  'marketing': 'Marketing',
  'sales': 'Sales',
  'billing': 'Billing',
  'customer-support': 'Customer Support',
  'legal-compliance': 'Legal / Compliance',
  'web-development': 'Web Development',
  'app-development': 'App Development',
  'graphics': 'Graphics',
  'video-production': 'Video Production',
  'audio-production': 'Audio Production',
  'research': 'Research',
  'communications': 'Communications',
  'crm': 'CRM',
  'openclaw-maintenance': 'OpenClaw Maintenance',
  'social-media': 'Social Media',
  'paid-advertisement': 'Paid Advertisement',
  // U038 (audit E8). Display names are the ones already ratified elsewhere:
  // DEFAULT_DEPARTMENTS (routing/departments.config.ts) declares
  // presentations='Presentations' and podcast='Podcast';
  // ceo-board/DevilsAdvocateFeed.tsx:71,74 uses the same two; the live
  // workspaces.name column agrees on all three. Nothing here is invented.
  // NOTE: 'anthology' is in NEITHER CANONICAL_SLUGS nor DEFAULT_DEPARTMENTS
  // (both 26 entries, measured 2026-07-26) yet DOES have a live workspace row.
  // It is labelled here so its chip renders, and it is deliberately NOT
  // asserted by the coverage test in step 4 — adding it to the department
  // registry is a separate decision this unit does not make.
  'presentations': 'Presentations',
  'podcast': 'Podcast',
  'anthology': 'Anthology',
  'general-task': 'General Task',
};

// UI-06 — the ten parent department labels, from the one resolver (CC-01).
// The card pill above names the specialty; this names the department it
// belongs to, so the board never shows a specialty in isolation.
const DEPARTMENT_LABELS: Record<string, string> = Object.fromEntries(
  DEPARTMENTS.map((d) => [d.id, d.label]),
);

/** Parent department label for a task's specialty identity, or null when the
 *  identity has no home in the ten departments (`custom`). Exported so the
 *  unit test asserts THIS implementation, not a re-declared copy. */
export function departmentLabelOf(identity: string | null | undefined): string | null {
  if (!identity) return null;
  const departmentId = screenDepartmentOf(canonicalDeptSlug(identity));
  if (departmentId === 'custom') return null;
  return DEPARTMENT_LABELS[departmentId] ?? null;
}

/**
 * R9-SIDEBAR — the board's ten-department strip: every department with its
 * specialties inside, from the one WF-09 resolver. Exported so the unit test
 * asserts the real listing the screen renders, not a re-declared copy.
 */
export function boardDepartmentCards(): DepartmentListing[] {
  return groupedDepartments();
}

/** The ten department-card ids. A selected value that is one of these picks a
 *  DEPARTMENT — so a task matches when its own specialty's HOME department is
 *  that card. Any other selected value is a specialty / workspace slug and
 *  keeps the legacy exact-label scope. */
const DEPARTMENT_CARD_IDS: ReadonlySet<string> = new Set(DEPARTMENTS.map((d) => d.id));

export function isDepartmentCardId(value: string | null | undefined): boolean {
  return !!value && DEPARTMENT_CARD_IDS.has(value);
}

/** F-20 — does a task belong to the selected department CARD? The task carries
 *  a specialty ('marketing', 'video', …); screenDepartmentOf() gives that specialty
 *  its one home among the ten. Exported so the unit test proves THIS predicate,
 *  never a re-declared copy. */
export function taskMatchesDepartmentCard(task: Task, cardId: string): boolean {
  return screenDepartmentOf(canonicalDeptSlug(task.department)) === cardId;
}

export function MissionQueue({ workspaceId, departmentFilter, boardKind = 'task', loadError, onRetry, dueDateWindowDays = 7, departmentCards = 'filter' }: MissionQueueProps) {
  const { tasks, agents, isLoading, updateTaskStatus, updateTask, addEvent, selectedDepartment, setSelectedDepartment } = useMissionControl();
  const selectedTaskIds = useMissionControl((s) => s.selectedTaskIds);
  const toggleTaskSelection = useMissionControl((s) => s.toggleTaskSelection);
  const clearTaskSelection = useMissionControl((s) => s.clearTaskSelection);
  const setSelectedTaskIds = useMissionControl((s) => s.setSelectedTaskIds);
  const bulkUpdateTaskStatuses = useMissionControl((s) => s.bulkUpdateTaskStatuses);
  const effectiveDepartment = departmentFilter !== undefined ? departmentFilter : selectedDepartment;
  // F-20 — the strip drives the board only where the board is NOT already
  // pinned to one workspace by the route.
  const departmentCardsMode = departmentCards === 'labels' || workspaceId ? 'labels' : 'filter';
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [editingTask, setEditingTask] = useState<Task | null>(null);
  // Opened via an "Answer" button: the modal focuses the audience input.
  const [focusAudience, setFocusAudience] = useState(false);
  const openAnswer = (task: Task) => { setFocusAudience(true); setEditingTask(task); };
  // Deep link (?task=<id>, used by the Devil's Advocate feed): open that task's
  // modal once it appears in the loaded board. Runs once per page load.
  const deepLinkHandled = useRef(false);
  useEffect(() => {
    if (deepLinkHandled.current || typeof window === 'undefined') return;
    const id = new URLSearchParams(window.location.search).get('task');
    if (!id) { deepLinkHandled.current = true; return; }
    const match = tasks.find((t) => t.id === id);
    if (match) { deepLinkHandled.current = true; setEditingTask(match); }
  }, [tasks]);
  const [draggedTask, setDraggedTask] = useState<Task | null>(null);
  const [activeFilter, setActiveFilter] = useState('total');
  // Live-overridable "Tasks Due" window (days). Starts at the prop default;
  // the user can adjust it via the dropdown next to the filter chips.
  const [dueWindowDays, setDueWindowDays] = useState(dueDateWindowDays);
  // MR-44 (fix2): the `dueDateWindowDays` prop is resolved ASYNCHRONOUSLY by the
  // parent page (it reads the board-SLA config via useDueDateWindowDays), so it
  // typically lands one render AFTER mount — useState's initializer alone would
  // leave the window stuck at the fallback. Sync the live window when the
  // resolved prop arrives. The prop only changes on config resolution (never on
  // the user's dropdown interaction), so this does not clobber a manual pick.
  useEffect(() => {
    setDueWindowDays(dueDateWindowDays);
  }, [dueDateWindowDays]);
  // Free-text board search (MR-26): when the search box has a term we fetch
  // matching tasks from the API (?q= param) rather than filtering the entire
  // store client-side. The server-side LIKE scan is bounded by the SQLite index
  // on tasks.title, so a board with hundreds of tasks stays performant.
  const [searchQuery, setSearchQuery] = useState('');
  // Server-side search results — populated only when searchQuery is non-empty.
  const [searchResults, setSearchResults] = useState<Task[] | null>(null);
  const [searchLoading, setSearchLoading] = useState(false);
  // Which column's "+" button opened the create modal — seeds the new task's
  // status instead of always defaulting to backlog. Null = the header-level
  // "New Task" button, which keeps the original backlog default.
  const [createColumnId, setCreateColumnId] = useState<string | null>(null);
  // Non-blocking error/info toasts for the board (drag-drop + Move-menu status
  // changes that the server rejected). See kanban/BoardToast.tsx.
  const [toasts, setToasts] = useState<BoardToastMessage[]>([]);
  // The task currently in the Blocked confirmation modal (dropped/moved onto
  // Blocked but not yet confirmed with the required human-only fields).
  const [blockingTask, setBlockingTask] = useState<Task | null>(null);

  // MR-45 — bulk operation in-flight state and assign target picker.
  const [bulkAssignAgentId, setBulkAssignAgentId] = useState('');
  const [bulkSubmitting, setBulkSubmitting] = useState(false);

  // U23 — "Drama videos" shows the same run cards in their own seven columns.
  const [runViewOn, setRunViewOn] = useState(false);
  const hasRuns = boardKind === 'task' && tasks.some(runColumnOf);
  const runView = runViewOn && hasRuns;

  // Select the active column set from BOARD_PRESETS; default is 'task' (7
  // columns, unchanged). Computed early (used by the scroll-tracking effects
  // below, not just the render loop).
  const COLUMNS = BOARD_PRESETS[runView ? 'run' : boardKind];
  // PBB-073 / T-35 — the stale/unknown lane is a read-only attention lane, so
  // it is never a MOVE target (the server has no such status).
  const MOVE_COLUMNS = COLUMNS.filter((c) => c.id !== STALE_COLUMN_ID);

  // ── Mobile column picker (board mobile-responsiveness finding) ───────────
  // Below `lg`, columns no longer stack vertically full-width — they render
  // as a horizontally-scrollable, snap-aligned strip (see the column
  // container className in the render loop). The picker is a row of
  // label+count pills that let a touch user jump straight to a column
  // instead of swiping through all of them; it tracks which column is
  // currently in view and highlights it.
  const [activeColumnIndex, setActiveColumnIndex] = useState(0);
  const columnRefs = useRef<Record<string, HTMLDivElement | null>>({});

  const scrollToColumn = useCallback((columnId: string, index: number) => {
    setActiveColumnIndex(index); // optimistic — the scroll listener will confirm it
    columnRefs.current[columnId]?.scrollIntoView({
      behavior: 'smooth',
      inline: 'start',
      block: 'nearest',
    });
  }, []);

  useEffect(() => {
    // Reset to the first column when the board preset changes (task <-> bug)
    // so the picker never highlights a column id that no longer exists.
    setActiveColumnIndex(0);
  }, [boardKind, runView]);

  const pushToast = useCallback((toast: Omit<BoardToastMessage, 'id'>) => {
    setToasts((prev) => [...prev, { id: crypto.randomUUID(), ...toast }]);
  }, []);
  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  // CC-016 — "this column is full" is said ONCE per drag, not once per
  // dragover event (the browser fires dragover continuously). Reset on the
  // next drag start.
  const capacityToastShown = useRef(false);
  const notifyColumnFull = useCallback((column: ColumnDef) => {
    if (capacityToastShown.current) return;
    capacityToastShown.current = true;
    pushToast({
      tone: 'info',
      title: `"${column.label}" is full`,
      detail: `This column holds up to ${column.maxWip} tasks at a time. Finish or move one first.`,
    });
  }, [pushToast]);

  // CC-017 — per-column "What is this column?" disclosure. The help is visible
  // text on first load and the button collapses it. Tracked as collapsed-so-far.
  const [collapsedHelp, setCollapsedHelp] = useState<Record<string, boolean>>({});
  const toggleHelp = useCallback((columnId: string) => {
    setCollapsedHelp((prev) => ({ ...prev, [columnId]: !prev[columnId] }));
  }, []);

  // ── Bug board state (boardKind === 'bug') ─────────────────────────────────
  // Bug tickets live in their own table (/api/bugs), not in tasks.
  // All bug board code paths are gated behind boardKind === 'bug'.
  const [bugTickets, setBugTickets] = useState<BugTicket[]>([]);
  const [bugLoading, setBugLoading] = useState(false);
  const [bugError, setBugError] = useState<string | null>(null);
  const [bugRetryCount, setBugRetryCount] = useState(0);

  useEffect(() => {
    if (boardKind !== 'bug') return;
    setBugLoading(true);
    setBugError(null);
    const qs = workspaceId ? `?workspace_id=${encodeURIComponent(workspaceId)}` : '?workspace_id=bugs';
    fetch(`/api/bugs${qs}`)
      .then((r) => r.json())
      .then((d) => setBugTickets(d.bugs ?? []))
      .catch((e) => {
        console.error('[MissionQueue] bug fetch error', e);
        setBugError('Failed to load bug tickets.');
      })
      .finally(() => setBugLoading(false));
  }, [boardKind, workspaceId, bugRetryCount]);

  const handleBugRetry = useCallback(() => {
    setBugRetryCount((c) => c + 1);
  }, []);

  // ── Server-side search (MR-26) ──────────────────────────────────────────
  // Debounced fetch against /api/tasks?q=<term> to avoid hammering the API on
  // every keystroke. When searchQuery is empty, clear search results so the
  // board falls back to the full store.
  useEffect(() => {
    if (boardKind !== 'task') return; // bug board has its own search scope
    const q = searchQuery.trim();
    if (!q) {
      setSearchResults(null);
      setSearchLoading(false);
      return;
    }
    setSearchLoading(true);
    const timer = setTimeout(async () => {
      try {
        const url = workspaceId
          ? `/api/tasks?q=${encodeURIComponent(q)}&workspace_id=${encodeURIComponent(workspaceId)}`
          : `/api/tasks?q=${encodeURIComponent(q)}`;
        const res = await fetch(url, { cache: 'no-store' });
        if (!res.ok) { setSearchResults(null); return; }
        const data = await res.json();
        // MR-26 paginated shape: { tasks, total } — extract the array.
        const results: Task[] = Array.isArray(data) ? data : (data.tasks ?? []);
        setSearchResults(results);
      } catch (err) {
        console.error('[MissionQueue] search fetch error', err);
        setSearchResults(null);
      } finally {
        setSearchLoading(false);
      }
    }, 250); // 250ms debounce
    return () => clearTimeout(timer);
  }, [searchQuery, workspaceId, boardKind]);

  // ── Horizontal scroll affordance state ────────────────────────────────────
  const scrollRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);
  // Navigator state: which columns are in view, how many are cut off on each
  // side, and the scroll-track thumb geometry (percent of the track).
  const [overflowing, setOverflowing] = useState(false);
  const [visibleCols, setVisibleCols] = useState<boolean[]>([]);
  const [hiddenLeft, setHiddenLeft] = useState(0);
  const [hiddenRight, setHiddenRight] = useState(0);
  const [thumb, setThumb] = useState({ left: 0, width: 100 });
  const trackRef = useRef<HTMLDivElement>(null);
  const [hintDone, setHintDone] = useState(false);

  const markHintDone = useCallback(() => {
    setHintDone(true);
    try { sessionStorage.setItem(SCROLL_HINT_KEY, '1'); } catch { /* storage blocked — pulse just stops for this view */ }
  }, []);

  useEffect(() => {
    try { if (sessionStorage.getItem(SCROLL_HINT_KEY)) setHintDone(true); } catch { /* ignore */ }
  }, []);

  const updateScrollState = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 8);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 8);
    setOverflowing(hasOverflow(el.clientWidth, el.scrollWidth));
    setThumb((prev) => {
      const t = thumbMetrics(el.scrollLeft, el.clientWidth, el.scrollWidth);
      return prev.left === t.left && prev.width === t.width ? prev : t;
    });

    // Column rects relative to the scroll content, so the visible range is
    // right for fixed (mobile) and flexible (desktop) column widths alike.
    const box = el.getBoundingClientRect();
    const rects = COLUMNS.flatMap((c) => {
      const node = columnRefs.current[c.id];
      if (!node) return [];
      const r = node.getBoundingClientRect();
      return [{ left: r.left - box.left + el.scrollLeft, width: r.width }];
    });
    const range = visibleRange(rects, el.scrollLeft, el.clientWidth);
    setVisibleCols((prev) =>
      prev.length === range.visible.length && prev.every((v, i) => v === range.visible[i]) ? prev : range.visible,
    );
    setHiddenLeft(range.hiddenLeft);
    setHiddenRight(range.hiddenRight);
    const firstVisible = range.visible.indexOf(true);
    if (firstVisible >= 0) setActiveColumnIndex((prev) => (prev === firstVisible ? prev : firstVisible));
    if (el.scrollLeft > 8) markHintDone(); // the user (or a pill click) scrolled — stop pulsing
  }, [COLUMNS, markHintDone]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    updateScrollState();
    el.addEventListener('scroll', updateScrollState, { passive: true });
    const ro = new ResizeObserver(updateScrollState);
    ro.observe(el);
    return () => {
      el.removeEventListener('scroll', updateScrollState);
      ro.disconnect();
    };
  }, [updateScrollState]);

  // Re-measure when column contents change the strip's size (tasks load in).
  useEffect(() => { updateScrollState(); }, [updateScrollState, isLoading, boardKind, tasks.length]);

  // Chevron step = one column (its width + the real flex gap), not a magic 320.
  const scrollByColumn = (dir: 1 | -1) => {
    const el = scrollRef.current;
    const a = columnRefs.current[COLUMNS[0]?.id];
    const b = columnRefs.current[COLUMNS[1]?.id];
    const step = a && b ? b.getBoundingClientRect().left - a.getBoundingClientRect().left : a?.offsetWidth ?? 320;
    markHintDone();
    el?.scrollBy({ left: dir * step, behavior: 'smooth' });
  };

  // Drag the scroll-track thumb: map pointer travel on the track to scroll travel.
  const onThumbPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    const track = trackRef.current;
    if (!el || !track) return;
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startScroll = el.scrollLeft;
    const ratio = el.scrollWidth / track.clientWidth;
    const move = (ev: PointerEvent) => { el.scrollLeft = startScroll + (ev.clientX - startX) * ratio; };
    const up = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
  };

  const onTrackClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const el = scrollRef.current;
    if (!el) return;
    const box = e.currentTarget.getBoundingClientRect();
    el.scrollTo({ left: trackClickToScrollLeft((e.clientX - box.left) / box.width, el.clientWidth, el.scrollWidth), behavior: 'smooth' });
  };

  // Focus View (single department) scopes by the workspace_id FK — the ONLY
  // relationship the schema enforces (tasks.workspace_id REFERENCES
  // workspaces.id). The free-text tasks.department column is unreliable: the
  // task-create flow only ever writes workspace_id (TaskModal sends no
  // department), the router stamps display NAMES, and seed scripts use short
  // slugs — so a slug-vs-name-vs-null mismatch silently empties the board.
  // When a workspaceId is passed (Focus View) we scope by it. The cross-
  // department /tasks/all view passes no workspaceId, so the legacy
  // department-slug selection (sidebar pill) still drives that board.
  const scopeByWorkspace = !!workspaceId && effectiveDepartment !== null && effectiveDepartment !== undefined;

  const matchesScope = (task: Task): boolean => {
    if (scopeByWorkspace) return task.workspace_id === workspaceId;
    if (effectiveDepartment) {
      // F-20 — a selected department CARD scopes by the task's specialty's home
      // department. Before this, the strip compared an id ('marketing-growth')
      // to a specialty ('marketing') and matched nothing: 0 of 30.
      if (isDepartmentCardId(effectiveDepartment)) {
        return taskMatchesDepartmentCard(task, canonicalDeptSlug(effectiveDepartment));
      }
      return canonicalDeptFromAnyLabel(task.department) === canonicalDeptFromAnyLabel(effectiveDepartment);
    }
    return true;
  };

  // ── Bug board helpers (only used when boardKind === 'bug') ─────────────────
  const getBugsByStatus = (statusId: string): BugTicket[] => {
    return bugTickets.filter((bug) => bug.status === (statusId as BugStatus));
  };

  const getTasksByStatus = (statusId: string) => {
    // MR-26 — when search is active, use server-side search results (already
    // filtered by title+description at the DB level) instead of the full
    // client-side store. This keeps the board performant on large deployments.
    const sourceTasks = searchResults !== null ? searchResults : tasks;
    const filteredByDept = sourceTasks.filter(matchesScope);
    // Six-column mapping (backlog / todo / review are synthetic UI columns
    // that aggregate several underlying statuses) — see taskToColumnId.
    const byColumn = filteredByDept.filter((task) => (runView ? runColumnOf(task) : taskToColumnId(task)) === statusId);

    // MR-26 — when search is server-side, the title/description filter has
    // already been applied by the API. Only apply client-side substring match
    // on the store fallback (no search results / empty query).
    const searchLower = searchResults !== null ? '' : searchQuery.trim().toLowerCase();
    const bySearch = !searchLower
      ? byColumn
      : byColumn.filter(
          (task) =>
            task.title.toLowerCase().includes(searchLower) ||
            (task.description || '').toLowerCase().includes(searchLower)
        );

    // Apply the active filter chip (was previously decorative).
    return bySearch.filter((task) => {
      // WI-15b (D1 Option B): exclude child tasks from the board — they
      // render ONLY nested under their parent PresentationParentCard.
      // A task with a non-null parent_task_id is a child phase card and
      // must not appear as a standalone card in any column.
      if (task.parent_task_id != null) return false;

      switch (activeFilter) {
        case 'due':
          // Only tasks with a due date in the configurable window OR overdue.
          // Driven by the `dueWindowDays` state (initialised from the prop,
          // user-adjustable via the window-size dropdown next to the filter chips).
          if (!task.due_date) return false;
          const due = new Date(task.due_date).getTime();
          const windowMs = dueWindowDays * 24 * 60 * 60 * 1000;
          return due - Date.now() <= windowMs;
        case 'agent':
          // Only tasks that have an assigned agent
          return !!task.assigned_agent_id;
        case 'completed':
          return task.status === 'done';
        case 'abandoned':
          // Item 19 — the engine's terminal vocabulary, projected onto the
          // row from the bound run's state.json (task.engine_terminal).
          // Distinct from 'completed' (engine DONE) and from blocked /
          // parked (a park has no terminal ABANDONED and stays findable
          // under its posted status).
          return task.engine_terminal === 'ABANDONED';
        case 'total':
        default:
          return true;
      }
    });
  };

  const handleDragStart = (e: React.DragEvent, task: Task) => {
    capacityToastShown.current = false;
    setDraggedTask(task);
    e.dataTransfer.effectAllowed = 'move';
  };

  const handleDragOver = (e: React.DragEvent, column?: ColumnDef, taskCount?: number) => {
    // When a column has a WIP limit and is already at capacity, disallow the
    // drop by not preventing the default (no drop zone). The dropTarget style
    // gating below also visually signals this — the column card list won't
    // show the drag-over highlight when at capacity. Say so once per drag
    // instead of silently refusing.
    if (column && taskCount !== undefined && isColumnAtCapacity(column, taskCount)) {
      notifyColumnFull(column);
      return; // don't prevent default — drop will be rejected by the browser
    }
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  };

  /**
   * Shared status-change path used by drag-drop, the touch "Move to..." menu
   * (item 9), and the Blocked-confirmation modal (item 2). Optimistically
   * updates the store, then PATCHes the server.
   *
   * Previously only `res.status === 400` was handled at all — any 403/422/500
   * left the optimistic move in place with no explanation, silently
   * desyncing the board from the server. Now ANY non-ok response reverts the
   * optimistic move and surfaces the server's {error, message/remediation/
   * hint} via a toast. The 'Triad incomplete' 400 keeps its existing special
   * case (open the edit modal instead of a toast).
   *
   * MR-27: Revert refetches the current task from the server (/api/tasks/[id])
   * instead of restoring a captured `previousStatus`. In a multi-tab scenario,
   * an SSE `task_updated` event can arrive between the optimistic store update
   * and the PATCH failure. Reverting with the stale captured status would
   * permanently overwrite the incoming SSE update, desyncing the board from the
   * server until the next page load. The refetch guarantees the revert writes
   * back the TRUE server state, and it reuses `updateTask` (the same path the
   * SSE handler uses) so the two are arbitration-free — whichever lands last
   * wins in the store, and both carry server-authoritative data.
   */
  const applyStatusChange = async (
    task: Task,
    targetStatus: TaskStatus,
    blockedDetails?: BlockTaskDetails,
  ) => {
    const previousStatus = task.status;
    updateTaskStatus(task.id, targetStatus);

    /**
     * MR-27: Revert the optimistic move by refetching the current task from the
     * server. This is safer than `updateTaskStatus(task.id, previousStatus)`
     * because an SSE update from another tab can arrive between the optimistic
     * store write and the PATCH failure — reverting with a stale captured status
     * would overwrite the SSE update and permanently desync the board.
     */
    const revertOptimisticMove = async () => {
      try {
        const res = await fetch(`/api/tasks/${task.id}`, { cache: 'no-store' });
        if (res.ok) {
          const serverTask: Task = await res.json();
          updateTask(serverTask);
          return;
        }
      } catch {
        // best-effort — fall through to the stale-status revert below
      }
      // The fetch failed; fall back to the captured status. An SSE update
      // could have landed, so this is a known gap, but the page's periodic
      // poll and the SSE stream will reconcile it eventually. We also push
      // a refresh toast so the operator knows the board may need a manual
      // refresh.
      updateTaskStatus(task.id, previousStatus);
      pushToast({
        tone: 'info',
        title: `Couldn't verify server state for "${task.title}"`,
        detail: 'The board may be out of sync. Refresh the page if the task appears in the wrong column.',
      });
    };

    try {
      const body: Record<string, unknown> = { status: targetStatus };
      if (blockedDetails) {
        body.blocked_reason = blockedDetails.blocked_reason;
        body.blocked_on_human = blockedDetails.blocked_on_human;
        body.ask = blockedDetails.ask;
      }

      const res = await fetch(`/api/tasks/${task.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });

      if (res.ok) {
        addEvent({
          id: crypto.randomUUID(),
          type: targetStatus === 'done' ? 'task_completed' : 'task_status_changed',
          task_id: task.id,
          message: `Task "${task.title}" moved to ${
            MOVE_COLUMNS.find((c) => c.id === taskToColumnId({ status: targetStatus }))?.label ?? targetStatus
          }`,
          created_at: new Date().toISOString(),
        });

        if (shouldTriggerAutoDispatch(previousStatus, targetStatus, task.assigned_agent_id)) {
          const result = await triggerAutoDispatch({
            taskId: task.id,
            taskTitle: task.title,
            agentId: task.assigned_agent_id,
            agentName: task.assigned_agent?.name || 'Unknown Agent',
            workspaceId: task.workspace_id,
          });

          if (!result.success) {
            console.error('Auto-dispatch failed:', result.error);
            pushToast({
              tone: 'error',
              title: `"${task.title}" has not started yet`,
              detail: task.assigned_agent_id
                ? 'We could not hand this task to your AI team just now. It will be retried automatically. You do not need to move it again.'
                : 'This task has no team member assigned. Open the task and choose who should do it.',
            });
          }
        }
        return;
      }

      // Non-ok response: revert the optimistic move and surface why.
      await revertOptimisticMove();

      let errBody: { error?: string; message?: string; missing?: string[]; remediation?: string; hint?: string } | null = null;
      try {
        errBody = await res.json();
      } catch {
        // non-JSON body — fall through to a generic toast below
      }

      if (res.status === 400 && errBody?.error === 'Triad incomplete' && Array.isArray(errBody.missing)) {
        // Unchanged behavior: open the task modal so the user can resolve the Triad inline.
        setEditingTask(task);
        return;
      }

      console.error('Failed to move task:', errBody?.error ?? `HTTP ${res.status}`);
      pushToast({
        tone: 'error',
        title: `Couldn't move "${task.title}"`,
        detail:
          errBody?.message ||
          errBody?.remediation ||
          errBody?.hint ||
          'Please try again. If it keeps happening, let your support contact know.',
      });
    } catch (error) {
      console.error('Failed to update task status:', error);
      await revertOptimisticMove();
      pushToast({
        tone: 'error',
        title: `Couldn't move "${task.title}"`,
        detail: 'Network error — the board move was reverted. Please retry.',
      });
    }
  };

  /**
   * Column-level move entry point shared by drag-drop (handleDrop below) and
   * the touch-friendly Move menu on each card (item 9). The Blocked column is
   * never PATCHed directly here — PATCH /api/tasks/[id] requires 3 human-only
   * fields (blocked_reason, blocked_on_human, ask) that a drag/tap alone
   * can't supply, so this opens BlockTaskModal instead and only PATCHes on
   * confirm (item 2). This is also what makes Blocked reachable at all: before
   * this, dropping on Blocked always 400'd and silently snapped back.
   */
  const handleColumnMove = (task: Task, targetColumnId: string) => {
    // The stale/unknown lane is a read-only ATTENTION lane, not a status. A
    // drop/“move to” aimed at it is a no-op (the server has no such status).
    if (targetColumnId === STALE_COLUMN_ID) return;
    const targetStatus = columnIdToStatus(targetColumnId);
    if (task.status === targetStatus) return;

    if (targetStatus === 'blocked') {
      // Move the card into Blocked immediately, matching the feedback of
      // every other column; the modal collects the required fields before
      // the PATCH actually persists it. Cancelling reverts this.
      updateTaskStatus(task.id, 'blocked');
      setBlockingTask(task); // snapshot still carries the ORIGINAL status for revert-on-cancel
      return;
    }

    void applyStatusChange(task, targetStatus);
  };

  const handleDrop = (e: React.DragEvent, targetColumnId: TaskStatus | 'todo') => {
    e.preventDefault();
    if (!draggedTask) return;
    const task = draggedTask;
    setDraggedTask(null);
    handleColumnMove(task, targetColumnId);
  };

  /**
   * MR-27: Cancel the Blocked move by refetching the task from the server
   * instead of restoring the captured status. While the Blocked-confirm modal
   * is open, an SSE update from another tab can change the task's server status
   * (e.g. a PATCH from another tab or an agent completion). Reverting with the
   * frozen snapshot from `setBlockingTask(task)` would overwrite that update.
   */
  const cancelBlockedMove = async () => {
    if (!blockingTask) { setBlockingTask(null); return; }
    try {
      const res = await fetch(`/api/tasks/${blockingTask.id}`, { cache: 'no-store' });
      if (res.ok) {
        const serverTask: Task = await res.json();
        updateTask(serverTask);
        setBlockingTask(null);
        return;
      }
    } catch { /* best-effort — fall through to the stale-status revert */ }
    updateTaskStatus(blockingTask.id, blockingTask.status);
    setBlockingTask(null);
  };

  // ── MR-45 bulk operations ────────────────────────────────────────────────
  // These fire the /api/tasks/bulk endpoint for the three supported operations:
  // move, archive, and assign. Each reverts the optimistic store update for any
  // individual failure and surfaces per-task error details via toasts.

  /** Compute accessible task IDs for the currently visible column. Used by the
   *  "Select all in column" checkbox in each column header. */
  const getAllVisibleTaskIds = useCallback((): string[] => {
    const allTaskIds: string[] = [];
    for (const column of COLUMNS) {
      const columnTasks = boardKind === 'bug'
        ? getBugsByStatus(column.id)
        : getTasksByStatus(column.id);
      for (const task of columnTasks) {
        allTaskIds.push(task.id);
      }
    }
    return allTaskIds;
    // getTasksByStatus and getBugsByStatus depend on tasks/bugTickets/searchQuery/activeFilter,
    // all of which are React state, so they trigger re-renders naturally.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tasks, bugTickets, searchQuery, activeFilter, boardKind]);

  const selectAllVisible = useCallback(() => {
    const visibleIds = getAllVisibleTaskIds();
    setSelectedTaskIds(new Set(visibleIds));
  }, [getAllVisibleTaskIds, setSelectedTaskIds]);

  const numSelected = selectedTaskIds.size;

  // CC-042 — show people the task's own title, never a truncated id.
  const taskTitleById = useMemo(() => new Map(tasks.map((t) => [t.id, t.title] as const)), [tasks]);

  const handleBulkMove = useCallback(async (targetColumnId: string) => {
    const targetStatus = columnIdToStatus(targetColumnId);
    const ids = Array.from(selectedTaskIds);
    if (ids.length === 0) return;

    // Skip blocked as a bulk target — it requires per-task human fields.
    if (targetStatus === 'blocked') {
      pushToast({
        tone: 'error',
        title: 'Cannot bulk-move to Blocked',
        detail: 'Blocked requires a reason, audience, and ask per task. Move tasks individually.',
      });
      return;
    }

    setBulkSubmitting(true);

    // Optimistic: apply to store first
    bulkUpdateTaskStatuses(ids, targetStatus);

    try {
      const res = await fetch('/api/tasks/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operation: 'move', taskIds: ids, targetStatus }),
      });
      const data = await res.json();

      if (!res.ok) throw new Error(data.error || 'Bulk move failed');

      // Revert any individual failures
      for (const r of data.results) {
        if (!r.ok) {
          // Revert to the original status — we don't have the previous status handy
          // without a store snapshot, so refetch instead.
          pushToast({
            tone: 'error',
            title: `Could not move "${taskTitleById.get(r.taskId) ?? 'this task'}"`,
            detail: r.error ?? 'Unknown error',
          });
        }
      }

      if (data.failed > 0) {
        pushToast({
          tone: 'error',
          title: `${data.failed} of ${data.total} tasks could not be moved`,
          detail: 'Reverted failed cards. Reload the board to see current state.',
        });
      } else {
        pushToast({
          tone: 'info',
          title: `Moved ${data.ok} task${data.ok === 1 ? '' : 's'} to ${
            MOVE_COLUMNS.find((c) => c.id === targetColumnId)?.label ?? targetColumnId
          }`,
        });
      }

      // Always refetch to reconcile fully
      setTimeout(async () => {
        try {
          const r = await fetch('/api/tasks');
          if (r.ok) useMissionControl.getState().setTasks(await r.json());
        } catch { /* best-effort */ }
      }, 300);
    } catch (err) {
      pushToast({
        tone: 'error',
        title: 'Bulk move failed',
        detail: (err as Error).message,
      });
      // Refetch to revert
      try {
        const r = await fetch('/api/tasks');
        if (r.ok) useMissionControl.getState().setTasks(await r.json());
      } catch { /* best-effort */ }
    } finally {
      setBulkSubmitting(false);
      clearTaskSelection();
    }
  }, [selectedTaskIds, bulkUpdateTaskStatuses, pushToast, clearTaskSelection]);

  const handleBulkArchive = useCallback(async () => {
    const ids = Array.from(selectedTaskIds);
    if (ids.length === 0) return;

    setBulkSubmitting(true);

    try {
      const res = await fetch('/api/tasks/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operation: 'archive', taskIds: ids }),
      });
      const data: {
        error?: string;
        total: number;
        ok: number;
        failed: number;
        results: { taskId: string; ok: boolean; error?: string }[];
      } = await res.json();

      if (!res.ok) throw new Error(data.error || 'Bulk archive failed');

      // Remove only the tasks the server actually archived. Cards whose archive
      // failed must stay on the board — filtering out every requested id here
      // would make failed-archive cards vanish from the UI even though the
      // server left them un-archived (they'll be hidden without includeArchived
      // only once genuinely archived).
      const archivedIds = new Set(
        data.results.filter((r) => r.ok).map((r) => r.taskId),
      );
      useMissionControl.getState().setTasks(
        useMissionControl.getState().tasks.filter((t) => !archivedIds.has(t.id)),
      );

      // Surface per-task failures (matches handleBulkMove's pattern).
      for (const r of data.results) {
        if (!r.ok) {
          pushToast({
            tone: 'error',
            title: `Could not archive "${taskTitleById.get(r.taskId) ?? 'this task'}"`,
            detail: r.error ?? 'Unknown error',
          });
        }
      }

      pushToast({
        tone: 'info',
        title: `Archived ${data.ok} task${data.ok === 1 ? '' : 's'}`,
      });

      if (data.failed > 0) {
        pushToast({
          tone: 'error',
          title: `${data.failed} of ${data.total} tasks could not be archived`,
        });
      }
    } catch (err) {
      pushToast({
        tone: 'error',
        title: 'Bulk archive failed',
        detail: (err as Error).message,
      });
    } finally {
      setBulkSubmitting(false);
      clearTaskSelection();
    }
  }, [selectedTaskIds, pushToast, clearTaskSelection]);

  const handleBulkAssign = useCallback(async () => {
    const ids = Array.from(selectedTaskIds);
    if (ids.length === 0 || !bulkAssignAgentId) return;

    setBulkSubmitting(true);

    try {
      const res = await fetch('/api/tasks/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ operation: 'assign', taskIds: ids, agentId: bulkAssignAgentId }),
      });
      const data = await res.json();

      if (!res.ok) throw new Error(data.error || 'Bulk assign failed');

      pushToast({
        tone: 'info',
        title: `Assigned ${data.ok} task${data.ok === 1 ? '' : 's'}`,
      });

      if (data.failed > 0) {
        pushToast({
          tone: 'error',
          title: `${data.failed} tasks could not be assigned`,
        });
      }

      // Refetch to get the updated agent info
      setTimeout(async () => {
        try {
          const r = await fetch('/api/tasks');
          if (r.ok) useMissionControl.getState().setTasks(await r.json());
        } catch { /* best-effort */ }
      }, 300);
    } catch (err) {
      pushToast({
        tone: 'error',
        title: 'Bulk assign failed',
        detail: (err as Error).message,
      });
    } finally {
      setBulkSubmitting(false);
      setBulkAssignAgentId('');
      clearTaskSelection();
    }
  }, [selectedTaskIds, bulkAssignAgentId, pushToast, clearTaskSelection]);

  const confirmBlockedMove = (details: BlockTaskDetails) => {
    if (!blockingTask) return;
    const task = blockingTask;
    setBlockingTask(null);
    void applyStatusChange(task, 'blocked', details);
  };

  // Filter tasks by selected department/workspace for accurate counts.
  // Mirrors the scoping used by getTasksByStatus so the "By Total Tasks"
  // chip count matches what the columns actually render.
  // MR-26 — when search is active, count search results instead of the full store.
  const countableTasks = searchResults !== null ? searchResults : tasks;
  const filteredTasks = countableTasks.filter(matchesScope);

  // CC-024 — the attention lane exists only when something needs attention.
  const displayColumns = boardKind === 'bug'
    ? COLUMNS
    : COLUMNS.filter((c) => c.id !== STALE_COLUMN_ID || getTasksByStatus(c.id).length > 0);

  // CC-043 — count each column ONCE per render, not once per card.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const columnTaskCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const c of COLUMNS) counts[c.id] = getTasksByStatus(c.id).length;
    return counts;
  }, [tasks, searchResults, searchQuery, activeFilter, effectiveDepartment, workspaceId, dueWindowDays, runView]);

  const boardIsEmpty =
    boardKind === 'task' &&
    filteredTasks.length === 0 &&
    !isLoading &&
    !searchQuery.trim() &&
    activeFilter === 'total';

  const filters = [
    {
      id: 'total',
      label: 'By Total Tasks',
      count: boardKind === 'bug' ? bugTickets.length : filteredTasks.length,
    },
    { id: 'due', label: 'Tasks Due' },
    { id: 'agent', label: 'By Agent' },
    { id: 'completed', label: 'Completed' },
    // Item 19 — engine-ABANDONED runs: the producer posts them as
    // `review`, so no status filter could ever find them before this.
    { id: 'abandoned', label: 'Stopped' },
  ];

  return (
    /* min-w-0 + min-h-0 (v4.66.0): flex items default to min-size:auto, which
       let this region silently grow past the dvh shell and clip the bottom
       card row with no scroll affordance — the reported bottom-cutoff bug. */
    <div className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden bg-bcc-bg">
      {/* Header */}
      <header className="bg-white h-auto lg:h-20 px-4 lg:px-8 py-3 lg:py-0 flex flex-col lg:flex-row items-start lg:items-center justify-between border-b border-gray-100 shrink-0 gap-3 lg:gap-0">
        <div className="flex items-center gap-3 w-full lg:w-auto">
          <h1 className="text-xl lg:text-2xl font-bold text-gray-900 tracking-tight">
            {boardKind === 'bug' ? 'Bug Board' : 'Task Board'}
          </h1>
          {effectiveDepartment && (
            <>
              <span className="hidden sm:block text-gray-300 mx-1">|</span>
              <div className="flex items-center gap-2 bg-brand-50 text-brand-700 px-2 lg:px-3 py-1 lg:py-1.5 rounded-lg border border-brand-100 ml-auto lg:ml-0">
                {/* U038: canonicalize before lookup — the same defence
                    ceo-board/DevilsAdvocateFeed.tsx:47 already applies, so a raw
                    variant ('dept-presentations', 'Presentations', 'billing')
                    resolves instead of degrading to the generic fallback. The
                    RAW value is still what renders when the lookup misses, so a
                    genuinely unknown department is visible rather than blank. */}
                <span className="text-base lg:text-lg leading-none">{departmentEmojis[canonicalDeptSlug(effectiveDepartment)] || departmentEmojis[effectiveDepartment] || '📋'}</span>
                <span className="font-semibold text-sm hidden sm:inline">{departmentNames[canonicalDeptSlug(effectiveDepartment)] || departmentNames[effectiveDepartment] || effectiveDepartment}</span>
                <button 
                  onClick={() => setSelectedDepartment(null)}
                  className="ml-1 p-0.5 rounded-md hover:bg-brand-100 text-brand-400 hover:text-brand-900 transition-colors"
                  title="Clear filter"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </>
          )}
        </div>
        <div className="flex items-center gap-2 lg:gap-3 w-full lg:w-auto justify-end">
          <button
            data-walkthrough="new-task"
            onClick={() => {
              // Header-level create has no column context — falls back to
              // TaskModal's own default (backlog).
              setCreateColumnId(null);
              setShowCreateModal(true);
            }}
            className="flex items-center gap-1.5 lg:gap-2 px-3 lg:px-5 py-2 lg:py-2.5 rounded-xl bg-brand-600 text-white font-semibold text-sm hover:bg-brand-700 transition-all shadow-md shadow-brand-200"
          >
            <Plus className="w-4 h-4" />
            <span className="hidden sm:inline">New Task</span>
            <span className="sm:hidden">New</span>
          </button>
        </div>
      </header>

      {/* Filter Tabs */}
      <div data-walkthrough="filters" className="bg-white px-4 lg:px-8 py-3 lg:py-3.5 border-b border-gray-100 flex flex-col sm:flex-row items-start sm:items-center justify-between shrink-0 gap-3 sm:gap-0">
        <div className="flex items-center gap-1 lg:gap-2 overflow-x-auto w-full sm:w-auto pb-2 sm:pb-0 -mx-4 sm:mx-0 px-4 sm:px-0">
          {filters.map((filter) => (
            <button
              key={filter.id}
              onClick={() => setActiveFilter(filter.id)}
              className={`px-3 lg:px-4 py-2 rounded-lg text-sm font-medium transition-all flex items-center gap-1.5 lg:gap-2 whitespace-nowrap ${
                activeFilter === filter.id
                  ? 'text-gray-900 bg-gray-100 font-semibold'
                  : 'text-gray-500 hover:bg-gray-50'
              }`}
            >
              <span className="hidden sm:inline">{filter.label}</span>
              <span className="sm:hidden">{filter.label.replace('By ', '').replace('Tasks ', '')}</span>
              {filter.count !== undefined && (
                <span className="px-1.5 lg:px-2 py-0.5 rounded-full bg-gray-200 text-badge font-bold text-gray-600">
                  {filter.count}
                </span>
              )}
            </button>
          ))}
          {hasRuns && (
            <button
              type="button"
              aria-pressed={runView}
              data-testid="drama-videos-view"
              onClick={() => { clearTaskSelection(); setRunViewOn(!runView); }}
              className={`px-3 lg:px-4 py-2 rounded-lg text-sm font-medium transition-all whitespace-nowrap ${
                runView ? 'text-gray-900 bg-gray-100 font-semibold' : 'text-gray-500 hover:bg-gray-50'
              }`}
            >
              Drama videos
            </button>
          )}
          {/* Due-date window dropdown — visible only when "Tasks Due" filter is active.
              Lets the user pick a horizon (1d / 3d / 7d / 14d / 30d) without leaving the board. */}
          {activeFilter === 'due' && (
            <select
              value={dueWindowDays}
              onChange={(e) => setDueWindowDays(Number(e.target.value))}
              aria-label="Due date window"
              className="px-2.5 py-2 rounded-lg text-sm font-medium bg-gray-50 border border-gray-200 text-gray-700 hover:border-gray-300 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent cursor-pointer"
            >
              <option value={1}>1 day</option>
              <option value={3}>3 days</option>
              <option value={7}>7 days</option>
              <option value={14}>14 days</option>
              <option value={30}>30 days</option>
            </select>
          )}
        </div>

        {/* Board search (MR-26) — server-side via /api/tasks?q=.
            Debounced 250ms; shows a spinner while the API fetch is in-flight.
            Bug board has no search per its own scope. */}
        {boardKind === 'task' && (
          <div className="relative w-full sm:w-64">
            <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" aria-hidden="true" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Search tasks..."
              aria-label="Search tasks by title or description"
              className="w-full bg-gray-50 border border-gray-200 rounded-lg pl-9 pr-8 py-2 text-sm text-gray-900 placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-transparent"
            />
            {searchLoading && (
              <div className="absolute right-2 top-1/2 -translate-y-1/2 w-4 h-4 border-2 border-gray-300 border-t-indigo-500 rounded-full animate-spin" aria-label="Searching" />
            )}
            {!searchLoading && searchQuery && (
              <button
                type="button"
                onClick={() => setSearchQuery('')}
                aria-label="Clear search"
                className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded-md text-gray-400 hover:text-gray-700 hover:bg-gray-100 transition-colors"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* R9-SIDEBAR — the ten departments, specialties inside, from the one
          WF-09 resolver. On a cross-department board the cards DRIVE the
          filter (F-20: clicking one scopes the board to that department's
          specialties). On a board that is already scoped to one workspace the
          strip is context, so it renders as plain labels. */}
      <div
        data-testid="board-department-cards"
        data-mode={departmentCardsMode}
        className="bg-white px-4 lg:px-8 pb-2.5 border-b border-gray-100 flex gap-2 overflow-x-auto shrink-0"
      >
        {boardDepartmentCards().map((card) => {
          const selected =
            !!effectiveDepartment && canonicalDeptSlug(effectiveDepartment) === card.id;
          const face = (
            <>
              <span className="block text-xs font-semibold text-gray-900 whitespace-nowrap">
                {card.label}
              </span>
              <span className="block text-[10px] leading-snug text-gray-500 whitespace-nowrap">
                {card.specialties.join(' · ')}
              </span>
            </>
          );
          if (departmentCardsMode === 'labels') {
            return (
              <div
                key={card.id}
                data-testid={`board-department-label-${card.id}`}
                title={`${card.label} — ${card.specialties.join(' · ')}`}
                className={`shrink-0 rounded-lg border px-2.5 py-1.5 text-left ${
                  selected ? 'bg-brand-50 border-brand-200' : 'bg-gray-50 border-gray-200'
                }`}
              >
                {face}
              </div>
            );
          }
          return (
            <button
              key={card.id}
              type="button"
              data-testid={`board-department-card-${card.id}`}
              onClick={() => setSelectedDepartment(selected ? null : card.id)}
              title={`${card.label} — ${card.specialties.join(' · ')}`}
              className={`shrink-0 rounded-lg border px-2.5 py-1.5 text-left transition-colors ${
                selected
                  ? 'bg-brand-50 border-brand-200 ring-1 ring-brand-200'
                  : 'bg-gray-50 border-gray-200 hover:bg-white hover:border-gray-300'
              }`}
            >
              {face}
            </button>
          );
        })}
      </div>

      {/* MR-45 — bulk selection toolbar. Appears when >=1 card is checked.
          Shows count + actions: move to column, archive, and assign. */}
      {boardKind === 'task' && numSelected > 0 && (
        <div className="bg-brand-600 text-white px-4 lg:px-8 py-2.5 flex flex-wrap items-center gap-3 shrink-0 animate-in fade-in slide-in-from-top-1 duration-150">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={clearTaskSelection}
              className="p-1 rounded-md hover:bg-brand-500 transition-colors"
              title="Clear selection"
              aria-label="Clear selection"
            >
              <XCircle className="w-4 h-4" />
            </button>
            <span className="text-sm font-semibold whitespace-nowrap">
              {numSelected} selected
            </span>
            <button
              type="button"
              onClick={selectAllVisible}
              className="text-xs underline underline-offset-2 hover:text-brand-100 whitespace-nowrap"
            >
              Select all visible
            </button>
          </div>

          <span className="hidden sm:block text-brand-400" aria-hidden="true">|</span>

          {/* Bulk move dropdown */}
          <div className="flex items-center gap-1.5 flex-wrap">
            <span className="text-xs text-brand-200 hidden sm:inline">Move to:</span>
            {COLUMNS.filter((c) => c.id !== 'blocked' && c.id !== STALE_COLUMN_ID).map((col) => (
              <button
                key={col.id}
                type="button"
                disabled={bulkSubmitting}
                onClick={() => handleBulkMove(col.id)}
                className="px-2 py-1 rounded-md bg-white/15 hover:bg-white/25 text-xs font-medium transition-colors disabled:opacity-50 whitespace-nowrap"
              >
                {col.label}
              </button>
            ))}
          </div>

          <span className="hidden sm:block text-brand-400" aria-hidden="true">|</span>

          {/* Bulk archive */}
          <button
            type="button"
            disabled={bulkSubmitting}
            onClick={handleBulkArchive}
            className="flex items-center gap-1 px-2 py-1 rounded-md bg-white/15 hover:bg-white/25 text-xs font-medium transition-colors disabled:opacity-50 whitespace-nowrap"
          >
            <Archive className="w-3.5 h-3.5" />
            Archive
          </button>

          {/* Bulk assign */}
          <div className="flex items-center gap-1.5">
            <select
              value={bulkAssignAgentId}
              onChange={(e) => setBulkAssignAgentId(e.target.value)}
              aria-label="Team member to assign the selected tasks to"
              className="w-full sm:w-44 px-2 py-1 rounded-md bg-white/20 text-white text-xs border border-white/20 focus:outline-none focus:ring-1 focus:ring-white/50"
            >
              <option value="" className="text-gray-900">Choose a team member…</option>
              {agents.map((agent) => (
                <option key={agent.id} value={agent.id} className="text-gray-900">
                  {agent.name}
                </option>
              ))}
            </select>
            <button
              type="button"
              disabled={bulkSubmitting || !bulkAssignAgentId.trim()}
              onClick={handleBulkAssign}
              className="flex items-center gap-1 px-2 py-1 rounded-md bg-white/15 hover:bg-white/25 text-xs font-medium transition-colors disabled:opacity-40 whitespace-nowrap"
            >
              <UserPlus className="w-3.5 h-3.5" />
              Assign
            </button>
          </div>
        </div>
      )}

      {/* Audience-confirm banner — a dashboard-created task has no chat to ask
          "who will read this?" in, so the board asks the person sitting at it. */}
      {(() => {
        const pending = filteredTasks.filter((t) => isOwnerQuestion(t));
        if (pending.length === 0) return null;
        return (
          <div role="alert" data-testid="audience-ask-banner" className="mx-4 mt-3 lg:mx-6 rounded-xl border border-amber-400 bg-amber-50 p-3 text-amber-900">
            <p className="text-sm font-semibold">
              {pending.length} task{pending.length === 1 ? '' : 's'} waiting for your answer
            </p>
            <ul className="mt-2 space-y-2">
              {pending.map((t) => (
                <li key={t.id} className="flex items-center justify-between gap-3">
                  <span className="min-w-0 text-xs">
                    <span className="font-medium">{t.title}</span>
                    <span className="block opacity-80">{AUDIENCE_ASK_TEXT}</span>
                  </span>
                  <button
                    type="button"
                    onClick={() => openAnswer(t)}
                    className="shrink-0 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700"
                  >
                    Answer
                  </button>
                </li>
              ))}
            </ul>
          </div>
        );
      })()}

      {/* Column navigator — the board's "top scrollbar". Below `lg` the
          columns are a snap-aligned strip (fixed width); at `lg`+ they flex to
          fit, and only scroll when the screen is genuinely too narrow. Either
          way this row of label+count pills works as a minimap: pills for the
          columns currently in view are highlighted, a click scrolls that
          column into view, and the slim track below mirrors the scroll window
          (click or drag it). The track is hidden when nothing overflows. */}
      <div className="bg-white px-4 lg:px-6 pt-2 pb-2 border-b border-gray-100 shrink-0">
        <div
          data-testid="kanban-column-picker"
          role="tablist"
          aria-label="Jump to board column"
          className="flex items-center gap-2 overflow-x-auto"
        >
          {displayColumns.map((column, index) => {
            const count =
              boardKind === 'bug' ? getBugsByStatus(column.id).length : getTasksByStatus(column.id).length;
            const isActive = overflowing ? !!visibleCols[index] : index === activeColumnIndex && visibleCols.length === 0;
            return (
              <button
                key={column.id}
                type="button"
                role="tab"
                aria-selected={isActive}
                data-testid={`column-picker-${column.id}`}
                onClick={() => scrollToColumn(column.id, index)}
                className={`shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold whitespace-nowrap transition-colors ${
                  isActive ? 'bg-gray-900 text-white' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                }`}
              >
                <span>{column.label}</span>
                <span
                  className={`px-1.5 py-0.5 rounded-full text-[10px] font-bold ${
                    isActive ? 'bg-white/20' : 'bg-gray-200 text-gray-500'
                  }`}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>
        {overflowing && (
          <div
            ref={trackRef}
            data-testid="kanban-scroll-track"
            onClick={onTrackClick}
            className="relative mt-2 h-2 rounded-full bg-gray-200 cursor-pointer hidden lg:block"
            aria-hidden="true"
          >
            <div
              data-testid="kanban-scroll-thumb"
              onPointerDown={onThumbPointerDown}
              onClick={(e) => e.stopPropagation()}
              className="absolute top-0 h-full rounded-full bg-brand-600 hover:bg-brand-700 cursor-grab active:cursor-grabbing touch-none"
              style={{ left: `${thumb.left}%`, width: `${thumb.width}%` }}
            />
          </div>
        )}
      </div>

      {/* Error banner for both boards */}
      {(() => {
        const err = boardKind === 'bug' ? bugError : loadError;
        const retry = boardKind === 'bug' && bugError ? handleBugRetry : onRetry;
        if (err && retry) {
          return <ErrorState onRetry={retry} />;
        }
        return null;
      })()}

      {/* Kanban Columns — scroll wrapper with always-visible scrollbar + affordances */}
      {/*
        Layout:
          • outer div: flex-1, relative, overflow-hidden — anchors the fade/button overlays
          • scrollRef div: kanban-scroll class (always-visible scrollbar), actual scroll container
          • left/right fade + chevron overlays: shown when scroll is possible in that direction
        The fade overlays use pointer-events:none so they never block card drag+drop.
        Chevron buttons have pointer-events:all and sit centred within each fade zone.
      */}
      <div className="flex-1 min-h-0 relative overflow-hidden">
        {/* Left scroll affordance — decorative fade + large chevron (+ "N more").
            Only the fade is aria-hidden; the button stays reachable. */}
        {canScrollLeft && (
          <>
            <div className="kanban-fade-left hidden lg:block" aria-hidden="true" />
            <div className="kanban-scroll-nav kanban-scroll-nav-left hidden lg:flex">
              <button
                type="button"
                className={`kanban-scroll-btn${hintDone ? '' : ' kanban-scroll-btn-pulse'}`}
                onClick={() => scrollByColumn(-1)}
                aria-label="Scroll board left"
              >
                <ChevronLeft className="w-6 h-6" />
              </button>
              {hiddenLeft > 0 && <span className="kanban-scroll-badge" aria-hidden="true">← {hiddenLeft} more</span>}
            </div>
          </>
        )}

        {/* Right scroll affordance */}
        {canScrollRight && (
          <>
            <div className="kanban-fade-right hidden lg:block" aria-hidden="true" />
            <div className="kanban-scroll-nav kanban-scroll-nav-right hidden lg:flex">
              {hiddenRight > 0 && <span className="kanban-scroll-badge" aria-hidden="true">{hiddenRight} more →</span>}
              <button
                type="button"
                className={`kanban-scroll-btn${hintDone ? '' : ' kanban-scroll-btn-pulse'}`}
                onClick={() => scrollByColumn(1)}
                aria-label="Scroll board right"
              >
                <ChevronRight className="w-6 h-6" />
              </button>
            </div>
          </>
        )}

        {/* CC-035 — whole-board empty state, above the columns. */}
        {boardIsEmpty && (
          <p className="px-4 lg:px-6 pt-4 text-sm text-gray-500">
            No tasks yet. Ask your AI team for something in chat, or press New Task.
          </p>
        )}

        {/* Actual scrollable column strip */}
        <div
          ref={scrollRef}
          className="kanban-scroll overflow-x-auto overflow-y-hidden overscroll-contain h-full p-4 lg:p-6 snap-x snap-mandatory lg:snap-none"
          role="region"
          aria-label="Task board columns — scroll left or right to see more"
          tabIndex={0}
        >
          <div className="flex flex-row gap-6 lg:gap-3 h-full pb-4">
            {boardKind === 'bug' ? (
              /* Bug Board -- 7 lifecycle lanes, read from /api/bugs */
              bugLoading ? (
                <div className="flex items-center justify-center w-full py-12 text-gray-400 text-sm">Loading bug tickets...</div>
              ) : (
                COLUMNS.map((column) => {
                  const columnBugs = getBugsByStatus(column.id);
                  return (
                    <div
                      key={column.id}
                      ref={(el) => { columnRefs.current[column.id] = el; }}
                      data-walkthrough={`bug-column-${column.id}`}
                      data-testid={`bug-column-${column.id}`}
                      className="w-[85vw] sm:w-80 shrink-0 snap-start lg:snap-align-none lg:flex-1 lg:min-w-[220px] lg:max-w-[340px] lg:w-auto flex flex-col gap-4 min-h-0"
                    >
                      {/* Column Header */}
                      <div className="flex items-center justify-between shrink-0">
                        <div className={`flex items-center gap-2 px-3 lg:px-4 py-2 lg:py-2.5 rounded-full text-white shadow-md ${column.gradient}`}>
                          <span className="text-badge font-bold bg-white/20 px-2 py-0.5 rounded-full">
                            {columnBugs.length}
                          </span>
                          <span className="text-sm font-bold">{column.label}</span>
                        </div>
                      </div>

                      {/* Bug Cards — min-h-0 keeps the list constrained so it
                          scrolls internally instead of clipping; pb-6 gives
                          the last card breathing room at the shell edge. */}
                      <div className="flex flex-col gap-3 lg:gap-4 overflow-y-auto min-h-0 pb-6 overscroll-contain pr-0 lg:pr-2">
                        {columnBugs.map((bug) => (
                          <BugCard key={bug.id} bug={bug} />
                        ))}
                      </div>
                    </div>
                  );
                })
              )
            ) : isLoading ? (
              /* Task Board — loading skeleton */
              COLUMNS.map((column) => (
                <div
                  key={column.id}
                  data-testid={`column-skeleton-${column.id}`}
                  className="w-[85vw] sm:w-80 shrink-0 snap-start lg:snap-align-none lg:flex-1 lg:min-w-[220px] lg:max-w-[340px] lg:w-auto flex flex-col gap-4 min-h-0"
                >
                  <div className="shrink-0">
                    <div className="inline-flex items-center gap-2 px-3 lg:px-4 py-2 lg:py-2.5 rounded-full shadow-md bg-gray-300 animate-pulse">
                      <span className="w-6 h-5 rounded-full bg-gray-400/50" />
                      <span className="h-4 w-16 rounded bg-gray-400/50" />
                    </div>
                  </div>
                  <div className="flex flex-col gap-3 lg:gap-4 overflow-y-auto min-h-0 pb-6 pr-0 lg:pr-2">
                    {[1, 2, 3].map((i) => (
                      <div key={i} className="h-20 bg-gray-100 rounded-2xl animate-pulse" />
                    ))}
                  </div>
                </div>
              ))
            ) : (
              /* Task Board — six status lanes + the stale/unknown attention
                 lane, with loading gate above */
              displayColumns.map((column) => {
                const columnTasks = getTasksByStatus(column.id);
                const atCapacity = isColumnAtCapacity(column, columnTasks.length);
                const capacityLabel = wipLabel(column, columnTasks.length);
                return (
                  <div
                    key={column.id}
                    ref={(el) => { columnRefs.current[column.id] = el; }}
                    data-walkthrough={`column-${column.id}`}
                    data-testid={`column-${column.id}`}
                    className={`w-[85vw] sm:w-80 shrink-0 snap-start lg:snap-align-none lg:flex-1 lg:min-w-[220px] lg:max-w-[340px] lg:w-auto flex flex-col gap-4 min-h-0${atCapacity ? ' kanban-column-at-capacity' : ''}`}
                    onDragOver={(e) => handleDragOver(e, column, columnTasks.length)}
                    onDrop={(e) => handleDrop(e, column.id as TaskStatus | 'todo')}
                  >
                    {/* Column Header */}
                    <div className="flex items-center justify-between shrink-0">
                      <div className="flex items-center gap-2">
                        {/* MR-45: select-all-in-column checkbox (a run's card is moved by its engine only) */}
                        {!runView && <button
                          type="button"
                          onClick={() => {
                            const colTaskIds = columnTasks.map((t) => t.id);
                            const allSelected = colTaskIds.every((id) => selectedTaskIds.has(id));
                            if (allSelected) {
                              // Deselect this column's tasks
                              const next = new Set(selectedTaskIds);
                              for (const id of colTaskIds) next.delete(id);
                              setSelectedTaskIds(next);
                            } else {
                              // Add this column's tasks to selection
                              const next = new Set(selectedTaskIds);
                              for (const id of colTaskIds) next.add(id);
                              setSelectedTaskIds(next);
                            }
                          }}
                          className="shrink-0 text-white/60 hover:text-white transition-colors"
                          title={columnTasks.every((t) => selectedTaskIds.has(t.id)) && columnTasks.length > 0 ? 'Deselect all in column' : 'Select all in column'}
                          aria-label={columnTasks.every((t) => selectedTaskIds.has(t.id)) && columnTasks.length > 0 ? `Deselect all in ${column.label}` : `Select all in ${column.label}`}
                        >
                          {columnTasks.length > 0 && columnTasks.every((t) => selectedTaskIds.has(t.id)) ? (
                            <CheckSquare className="w-4 h-4" />
                          ) : (
                            <Square className="w-4 h-4" />
                          )}
                        </button>}
                        <div
                          className={`flex items-center gap-2 px-3 lg:px-4 py-2 lg:py-2.5 rounded-full text-white shadow-md cursor-help ${atCapacity ? 'kanban-column-pill-at-capacity' : column.gradient}`}
                          title={atCapacity ? `${column.tooltip ?? ''} (holds up to ${column.maxWip} at a time)` : column.tooltip ?? undefined}
                        >
                          <span className={`text-badge font-bold px-2 py-0.5 rounded-full ${atCapacity ? 'bg-red-400 text-white' : 'bg-white/20'}`}>
                            {capacityLabel ?? columnTasks.length}
                          </span>
                          <span className="text-sm font-bold">{column.label}</span>
                          {atCapacity && (
                            <span className="text-badge font-bold bg-red-400 text-white px-1.5 py-0.5 rounded-full" aria-label={`This column is full — it holds up to ${column.maxWip} at a time`}>
                              Full
                            </span>
                          )}
                        </div>
                      </div>
                      {/* CC-025 — no "+" where a new card cannot honestly
                          start: Blocked needs human-only fields, the attention
                          lane is read-only, and Review / Done need evidence
                          that a brand-new task does not have. */}
                      {!runView && column.id !== 'blocked' && column.id !== STALE_COLUMN_ID && column.id !== 'review' && column.id !== 'done' && (
                        <button
                          type="button"
                          onClick={() => {
                            // Seed the create form's status from this column
                            // instead of always defaulting to backlog.
                            setCreateColumnId(column.id);
                            setShowCreateModal(true);
                          }}
                          title={`Add a task to ${column.label}`}
                          aria-label={`Add a task to ${column.label}`}
                          className="w-8 h-8 flex items-center justify-center rounded-lg bg-white border border-gray-100 text-gray-400 hover:text-gray-900 hover:shadow-sm transition-all"
                        >
                          <Plus className="w-4 h-4" />
                        </button>
                      )}
                    </div>

                    {/* CC-017 — the column's meaning as visible text, not only a
                        hover title. Shown on first load; a real button collapses
                        it. */}
                    {column.tooltip && (
                      <div className="shrink-0 -mt-2">
                        <button
                          type="button"
                          aria-expanded={!collapsedHelp[column.id]}
                          onClick={() => toggleHelp(column.id)}
                          className="text-[11px] font-medium text-gray-500 underline underline-offset-2 hover:text-gray-800"
                        >
                          What is this column?
                        </button>
                        {!collapsedHelp[column.id] && (
                          <p className="mt-1 text-[11px] leading-snug text-gray-500">{column.tooltip}</p>
                        )}
                      </div>
                    )}

                    {/* Tasks — min-h-0 keeps the list constrained so it
                        scrolls internally instead of clipping; pb-6 gives
                        the last card breathing room at the shell edge. */}
                    <div className={`flex flex-col gap-3 lg:gap-4 overflow-y-auto min-h-0 pb-6 overscroll-contain pr-0 lg:pr-2${atCapacity ? ' kanban-drop-target-at-capacity' : ''}`}>
                      {columnTasks.length === 0 ? (
                        <div className="flex flex-col items-center justify-center py-10 text-gray-300 select-none">
                          <InboxIcon className="w-7 h-7 mb-2" aria-hidden="true" />
                          <span className="text-xs font-medium text-gray-400">
                            {searchQuery.trim() !== '' || activeFilter !== 'total'
                              ? 'No tasks match this filter'
                              : effectiveDepartment
                                ? 'No tasks in this department'
                                : COLUMN_EMPTY_TEXT[column.id] ?? 'Nothing here yet.'}
                          </span>
                          {(searchQuery.trim() !== '' || activeFilter !== 'total') && (
                            <button
                              type="button"
                              onClick={() => { setSearchQuery(''); setActiveFilter('total'); }}
                              className="mt-2 text-xs font-medium text-brand-600 underline underline-offset-2 hover:text-brand-800"
                            >
                              Clear filter
                            </button>
                          )}
                        </div>
                      ) : (
                        columnTasks.map((task) => {
                          // WI-15b (D1 Option B — NESTED subtasks):
                          // presentations department parent tasks render
                          // as a nested card with phase children instead
                          // of the flat generic TaskCard.
                          const dept = canonicalDeptSlug(task.department);
                          if (dept === 'presentations') {
                            // FIX 51b — the parent card gets the SAME card
                            // face affordances as flat TaskCards: native drag
                            // via the shared handleDragStart, column moves
                            // through the shared handleColumnMove (incl. the
                            // Blocked confirmation modal), the touch-friendly
                            // MoveTaskMenu, and the full Task row (`t.*`
                            // SELECT) so the shared BlockedPanel shows real
                            // block state.
                            return (
                              <PresentationParentCard
                                key={task.id}
                                taskId={task.id}
                                isDragging={draggedTask?.id === task.id}
                                isCompleted={column.id === 'done'}
                                onOpenParent={() => setEditingTask(task)}
                                onOpenChild={(childId) => {
                                  // Find the child task in the store and open it
                                  const child = tasks.find(
                                    (t) => t.id === childId,
                                  );
                                  if (child) setEditingTask(child);
                                }}
                                onDragStart={(e) => handleDragStart(e, task)}
                                onMove={(tid, targetColumnId) => {
                                  if (tid !== task.id) return;
                                  handleColumnMove(task, targetColumnId);
                                }}
                                columns={MOVE_COLUMNS}
                                currentColumnId={column.id}
                                columnTaskCounts={columnTaskCounts}
                                parentTask={task}
                              />
                            );
                          }
                          return (
                            <TaskCard
                              key={task.id}
                              task={task}
                              onDragStart={handleDragStart}
                              onClick={() => setEditingTask(task)}
                              onAnswer={() => openAnswer(task)}
                              isDragging={draggedTask?.id === task.id}
                              isCompleted={column.id === 'done'}
                              columns={MOVE_COLUMNS}
                              currentColumnId={column.id}
                              onMove={handleColumnMove}
                              columnTaskCounts={columnTaskCounts}
                            />
                          );
                        })
                      )}
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>

      {/* Modals */}
      {showCreateModal && (
        <TaskModal
          onClose={() => {
            setShowCreateModal(false);
            setCreateColumnId(null);
          }}
          workspaceId={workspaceId}
          // A "+" pressed on the Done/Review column cannot seed a task into
          // that status (POST /api/tasks refuses done/review at create — no
          // deliverable exists yet). The column's own status is still passed
          // through: TaskModal downgrades it (createSubmitStatus) and says so,
          // so the operator sees WHERE the task is going and why, instead of
          // the create 403'ing.
          initialStatus={createColumnId ? columnIdToStatus(createColumnId) : undefined}
        />
      )}
      {editingTask && (
        <TaskModal task={editingTask} onClose={() => { setEditingTask(null); setFocusAudience(false); }} workspaceId={workspaceId} focusAudience={focusAudience} />
      )}
      {/* Blocked-column confirmation (item 2) — collects the human-only
          fields PATCH /api/tasks/[id] requires before the move is persisted. */}
      {blockingTask && (
        <BlockTaskModal
          taskTitle={blockingTask.title}
          onConfirm={confirmBlockedMove}
          onCancel={cancelBlockedMove}
        />
      )}

      {/* Non-blocking error/info toasts (item 1) */}
      <BoardToastStack toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}

export interface TaskCardProps {
  task: Task;
  onDragStart: (e: React.DragEvent, task: Task) => void;
  onClick: () => void;
  /** Opens the task modal focused on the audience question (pending-confirm chip). */
  onAnswer?: () => void;
  isDragging: boolean;
  isCompleted?: boolean;
  /** Board columns, for the touch-friendly Move menu (item 9). */
  columns: { id: string; label: string; maxWip?: number }[];
  /** Which column this card is currently rendered under (from the parent's render loop). */
  currentColumnId: string;
  /** Fires the shared status-change path (same one drag-drop uses, including the Blocked modal). */
  onMove: (task: Task, targetColumnId: string) => void;
  /** Current task count per column id, for WIP limit enforcement in the Move menu. */
  columnTaskCounts?: Record<string, number>;
}

/**
 * PBB-073 / T-35 — card-face lifecycle chip.
 *
 * Renders NOTHING for a live card. For a card the event stream can no longer
 * prove it states the condition AND the last event time, verbatim, so the
 * operator never has to guess whether a column is real:
 *   - source record deleted      → "STALE · source deleted · <time>"
 *   - stalled past the threshold → "STALE · no event since <time>"
 *   - unrecognised event status  → "UNKNOWN · <status>"
 */
export function LifecycleChip({ lifecycle }: { lifecycle?: LifecycleCard | null }) {
  if (!lifecycle || lifecycle.state === 'live') return null;

  const lastEvent = lifecycle.last_event_at;
  const timeNote = lastEvent ? `last event ${lastEvent}` : 'no event on record';
  const lastEventAgo = lastEvent ? formatDistanceToNow(new Date(lastEvent), { addSuffix: true }) : null;

  if (lifecycle.state === 'unknown') {
    const kind = lifecycle.unknown_event_type ?? 'unrecognised status';
    return (
      <span
        data-testid="lifecycle-chip-unknown"
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold bg-purple-100 text-purple-800 border border-purple-300"
        title={`Newest lifecycle event carries a status the board does not recognise (${kind}). It is surfaced as UNKNOWN instead of being dropped. ${timeNote}.`}
      >
        Needs a look
      </span>
    );
  }

  const detail = lifecycle.stale_reason === 'source_missing' ? 'source deleted' : 'no event since';
  return (
    <span
      data-testid="lifecycle-chip-stale"
      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold bg-red-100 text-red-800 border border-red-300"
      title={`This card's lifecycle can no longer be proven from the event stream (${detail}). ${timeNote}.`}
    >
      {lastEventAgo ? `No update since ${lastEventAgo}` : 'No update on record'}
    </span>
  );
}

/**
 * MR-46 — Agent status dot color mapping.
 * Agents.status CHECK accepts: standby, working, busy, degraded, offline (migration 034).
 * Exported for unit testing (MR-46 fix2).
 */
export function getAgentStatusDot(status: string | undefined): string {
  switch (status) {
    case 'working':  return 'bg-emerald-500';
    case 'busy':     return 'bg-amber-500';
    case 'degraded': return 'bg-orange-500';
    case 'offline':  return 'bg-gray-400';
    default:         return 'bg-blue-400'; // standby
  }
}

// Exported (not just used internally) so the U37 (C-06) class-b hold chip has
// a direct render-level test target, matching the existing pattern of
// exporting card-face pieces for testability (kanban/TaskCard.tsx's
// PersonaSlotChips/PersonaScopeChips).
export function TaskCard({ task, onDragStart, onClick, onAnswer, isDragging, isCompleted, columns, currentColumnId, onMove, columnTaskCounts }: TaskCardProps) {
  const isSelected = useMissionControl((s) => s.selectedTaskIds.has(task.id));
  const toggleSelection = useMissionControl((s) => s.toggleTaskSelection);

  if (task.source === AD_TO_TEXT_BOARD_SOURCE) {
    const href = task.result_location?.startsWith('/ad-to-text?campaignId=') ? task.result_location : '/ad-to-text';
    const [status, role] = task.description?.split('\n') ?? [];
    return (
      <article className="bg-white rounded-xl border border-gray-100 p-4 w-full shadow-sm">
        <div className="flex flex-wrap items-center gap-2 mb-2">
          <StatusPill status={task.status} />
          <LifecycleChip lifecycle={task.lifecycle} />
        </div>
        <h3 className="text-base font-semibold text-gray-900 leading-snug">{task.title}</h3>
        {status && <p className="mt-1 text-sm text-gray-700">{status}</p>}
        {role && <p className="mt-1 text-xs text-gray-600">{role}</p>}
        {task.block_reason && <p className="mt-2 text-sm text-amber-900">{task.block_reason}</p>}
        <Link href={href} className="mt-2 inline-flex items-center gap-2 min-h-11 text-sm font-semibold text-brand-700 hover:underline">
          Open campaign <ArrowRight className="h-4 w-4" aria-hidden="true" />
        </Link>
      </article>
    );
  }

  // U23 — a Drama Studio run's one card has a face of its own; the engine moves it.
  if (runColumnOf(task)) return <DramaRunCard task={task} onOpen={onClick} />;

  // UI-06 — parent department label shown next to the specialty chip.
  const departmentLabel = departmentLabelOf(task.department);


  // Status pill — FIX 51a: extracted to kanban/StatusPill.tsx (shared with
  // PresentationParentCard); style/label maps no longer live here.

  // Priority pill styles (for new pill tags)
  const priorityPillStyles: Record<string, string> = {
    critical: 'bg-red-100 text-red-700',
    high: 'bg-amber-100 text-amber-700',
    medium: 'bg-gray-100 text-gray-600',
    low: 'bg-blue-50 text-blue-500',
  };

  const priorityLabels: Record<string, string> = {
    critical: 'Critical',
    high: 'High',
    medium: 'Medium',
    low: 'Low',
  };

  // Department emoji mapping
  // Get avatar gradient based on agent or task id
  const getAvatarGradient = (index: number) => {
    const gradients = [
      'avatar-gradient-1',
      'avatar-gradient-2',
      'avatar-gradient-3',
      'avatar-gradient-4',
      'avatar-gradient-5',
    ];
    return gradients[index % gradients.length];
  };

  return (
    <div
      draggable
      onDragStart={(e) => onDragStart(e, task)}
      onClick={onClick}
      className={`bg-white rounded-xl lg:rounded-2xl p-4 lg:p-5 card-shadow card-hover cursor-pointer border w-full ${
        isDragging ? 'opacity-50 scale-95' : ''
      } ${isCompleted ? 'opacity-75' : ''} ${
        isSelected ? 'border-brand-500 ring-2 ring-brand-200' : 'border-gray-50'
      }`}
    >
      {/* MR-45 bulk-select checkbox + title row */}
      <div className="flex items-start justify-between gap-2 mb-1">
        <div className="flex items-start gap-2 flex-1 min-w-0">
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              toggleSelection(task.id);
            }}
            className="mt-0.5 shrink-0 text-gray-300 hover:text-brand-600 transition-colors"
            title={isSelected ? 'Deselect this task' : 'Select this task'}
            aria-label={isSelected ? `Deselect "${task.title}"` : `Select "${task.title}"`}
          >
            {isSelected ? (
              <CheckSquare className="w-5 h-5 text-brand-600" />
            ) : (
              <Square className="w-5 h-5" />
            )}
          </button>
          <h3 className={`text-base font-semibold text-gray-900 leading-snug min-w-0 ${isCompleted ? 'line-through text-gray-400' : ''}`}>
            {task.title}
          </h3>
        </div>
        <MoveTaskMenu
          columns={columns}
          currentColumnId={currentColumnId}
          taskTitle={task.title}
          onSelect={(columnId) => onMove(task, columnId)}
          columnTaskCounts={columnTaskCounts}
        />
      </div>

      {/* Anthology card face (SPEC B11 / U12) — participant name, book chip,
          9-segment S0→S9 bar, stage badge, "waiting on you" age. Renders ONLY
          for source==='anthology' cards; every other card is unaffected. */}
      {isAnthologyTask(task) && <AnthologyCardFace task={task} />}

      {/* K02 — "Open campaign" on funnel-campaign cards only; renders nothing for any other source. */}
      <FunnelCardLink task={task} />

      {/* Pill Tags Row */}
      <div className="flex flex-wrap gap-1.5 mb-3">
        {/* Status Pill — FIX 51a: shared extracted component (kanban/StatusPill.tsx) */}
        <StatusPill status={task.status} />

        {/* PBB-073 / T-35 — lifecycle truth. A card the event stream can no
            longer prove is labelled here, with the LAST event time it has, so
            it can never sit silently in a column looking healthy. */}
        <LifecycleChip lifecycle={task.lifecycle} />

        {/* P2-01 step 2 — "why is this here?" affordance: on a Being-Prepared
            (backlog) card, shows WHICH triad element(s) are still missing.
            Client-safe presence mirror of the server's Triad Rule gate — see
            src/lib/board-labels.ts for why this can't just import checkTriad
            directly (that module reads the DB and this is a 'use client'
            component). */}
        {task.status === 'backlog' && (() => {
          const missingTriad = triadMissingFields(task);
          if (missingTriad.length === 0) return null;
          return (
            <span
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-amber-50 text-amber-700 border border-amber-200"
              title={`Why is this here? "${BACKLOG_COLUMN_LABEL}" means it is still getting ready: it needs a description, a playbook and a working style before it can start.`}
            >
              🧩 {triadMissingPillText(missingTriad)}
            </span>
          );
        })()}

        {/* STRANDED-02 — engine-owned waiting chip. A card an ENGINE owns is
            refused by every board advancer by design (the engine is its only
            executor), and that refusal used to be invisible: the card sat in
            Backlog looking exactly like ordinary queued work while its engine
            had died hours earlier. Derived from source+status, so it can never
            disagree with the refusal and it clears itself the moment the engine
            advances the card. */}
        {(() => {
          const engineWaiting = engineOwnedWaitingLabel(task.source, task.status);
          if (!engineWaiting) return null;
          return (
            <span
              className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-slate-100 text-slate-700 border border-slate-300"
              title={`${engineWaiting}. The owning engine creates, runs and completes this card itself — the board will never start it. If it has not moved in hours, the engine is stalled, not the board.`}
            >
              ⚙️ {engineWaiting}
            </span>
          );
        })()}

        {/* Persona Pill — typed fields from Task interface (Hop 10) */}
        {task.persona_name && (
          <span
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-brand-50 text-brand-700"
            title={task.persona_mode ? `${task.persona_name} (${task.persona_mode})` : task.persona_name ?? undefined}
          >
            🧠 {task.persona_name}
            {task.persona_mode && task.persona_mode !== 'leadership' && (
              <span className="text-[10px] opacity-70">· {task.persona_mode}</span>
            )}
          </span>
        )}

        {/* Awaiting-audience-confirm chip (P4-02 step 5) — the audience/topic
            duality was previously invisible on the card: a content task's voice
            blend silently held for confirmation and, unconfirmed, released under
            a neutral house voice after 30 min. This chip surfaces the pending
            confirm gate on the card face so the operator sees it without opening
            the modal. */}
        {isOwnerQuestion(task) && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); (onAnswer ?? onClick)(); }}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold bg-amber-500 text-white border border-amber-600 hover:bg-amber-600"
            title="This task is waiting for you to say who will read it. Click to answer. If you don't, it starts after 30 minutes in a neutral house voice."
          >
            ❓ Needs your answer: who will read this?
          </button>
        )}
        {writtenForLabel(task) && (
          <button
            type="button"
            data-testid="written-for-chip"
            onClick={(e) => { e.stopPropagation(); (onAnswer ?? onClick)(); }}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-gray-100 text-gray-700 border border-gray-300 hover:bg-gray-200"
            title="We assumed who will read this and started right away. Click to change it."
          >
            ✍️ Written for {writtenForChipLabel(task)} · Change
          </button>
        )}
        {/* Planning Mode hold chip — a task waiting on the planning Q&A sits in
            Being Prepared; without this the owner who closed the modal has no
            visible reason. Click reopens the modal (Planning tab). */}
        {needsPlanningAnswer(task) && (
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); onClick(); }}
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-semibold bg-indigo-500 text-white border border-indigo-600 hover:bg-indigo-600"
            title="This task is waiting for you to answer the Planning Mode questions before it can start. Click to open it."
          >
            📝 Planning — answer the questions
          </button>
        )}
        {task.blend_confirm_state === 'deadline_fallback' && (
          <span
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-orange-100 text-orange-800 border border-orange-300"
            title="The audience was never confirmed in time — this task released under the neutral house voice. Confirm the audience to re-voice future work."
          >
            ⚠️ Written in a neutral voice
          </span>
        )}

        {/* Persona-mismatch chip (B-U6 / U20) — the declared-vs-used comparator.
            A bundle-carrying build can never have its blend silently ignored: the
            producer reports the voice it ACTUALLY wrote with (cc_board.py's
            BuildPhaseDriver.persona_used), and when that diverges from the voice
            this card DECLARED (voice_persona_id), the divergence is never silent.
            Agreement renders nothing — this chip is absent on every matching card. */}
        {task.persona_mismatch && (
          <span
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-red-100 text-red-800 border border-red-300"
            title={
              task.persona_mismatch.reason === 'persona_bundle_revision_mismatch'
                ? task.persona_mismatch.revision_source === 'stored'
                  ? 'The stored persona decision was rebuilt after this execution was dispatched — ' +
                    'the working decision is no longer the one the producer was handed, so ' +
                    'selected/stored/dispatched hashes disagree. Open the task to resolve.'
                  : 'The producer reported running a persona bundle revision other than the one ' +
                    'this execution was dispatched with — assigned-vs-used hashes disagree. ' +
                    'Open the task to resolve.'
                : `Declared voice "${humanize(task.persona_mismatch.declared_voice_persona_id || '')}" but the ` +
                  `producer wrote with "${humanize(task.persona_mismatch.used_voice_persona_id || '')}"` +
                  (task.persona_mismatch.page ? ` on page "${task.persona_mismatch.page}"` : '') +
                  ' — open the task to resolve.'
            }
          >
            🚨 Working style needs a look
          </span>
        )}

        {/* Class-b hold chip (U37 / C-06) — "routed but not runnable". The
            dispatcher already HOLDs a task loudly (durable
            routed_but_not_dispatched activity + events row, capped +
            self-healing — task-dispatcher.ts RESOLVER-DISPATCH gate) when an
            agent is routed but has no OpenClaw runtime wired on this box; that
            signal was previously visible ONLY in the activity feed. Derived
            from the LATEST activity (dispatch_hold, src/lib/dispatch-hold.ts),
            so this chip disappears the instant the runtime is wired and one
            dispatch succeeds — never a stale banner (binary acceptance (b)). */}
        {task.dispatch_hold && (
          <span
            data-testid="dispatch-hold-chip"
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-orange-100 text-orange-800 border border-orange-300"
            title={task.dispatch_hold.message}
          >
            🔌 Team member not connected yet
          </span>
        )}

        {/* Model Pill (v4.0.1 P0-7) — shows the model resolved at dispatch.
            If model_id is null, renders a dimmed "no model" placeholder. */}
        <ModelPill task={task} />


        {/* Priority Pill */}
        <span className={`inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium ${
          priorityPillStyles[task.priority] || 'bg-gray-100 text-gray-600'
        }`}>
          {priorityLabels[task.priority] || task.priority}
        </span>

        {/* Department Pill */}
        {task.department && (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-blue-100 text-blue-700">
            {departmentEmojis[canonicalDeptSlug(task.department)] || departmentEmojis[task.department.toLowerCase()] || '🏢'} {departmentNames[canonicalDeptSlug(task.department)] || departmentNames[task.department.toLowerCase()] || task.department}
          </span>
        )}

        {/* UI-06 — Department label next to the specialty. The pill above names
            the specialty; this names its one home department so the operator
            never sees a specialty with no department context. */}
        {departmentLabel && (
          <span
            className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-indigo-50 text-indigo-700 border border-indigo-100"
            title={`${departmentNames[canonicalDeptSlug(task.department)] || task.department} is a specialty in the ${departmentLabel} department.`}
          >
            {departmentLabel}
          </span>
        )}

        {/* Agent Pill — guard against a null/empty agent name (belt-and-suspenders;
            the API now drops null-name agent objects at the source).
            MR-46: the agent pill now includes a status dot so operators can
            tell at a glance if the assigned agent is working, standby, or offline. */}
        {task.assigned_agent && (task.assigned_agent as { name: string | null }).name && (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-teal-100 text-teal-700">
            <span
              className={`inline-block w-1.5 h-1.5 rounded-full flex-shrink-0 ${getAgentStatusDot(
                (task.assigned_agent as { status?: string }).status,
              )}`}
              title={`Assigned agent is ${(task.assigned_agent as { status?: string }).status || 'standby'}`}
            />
            {(task.assigned_agent as { name: string }).name}
          </span>
        )}

        {/* Skill 35 — Marketing-dept Publish button (no-op for non-marketing) */}
        <MarketingPublishButton task={task} />
      </div>

      {/* DEP-5 / F3.7 + F3.9 — per-sub-task persona slot chips (multi-persona tasks only) */}
      <PersonaSlotChips task={task} />

      {/* A-U5 — per-page/scoped persona blend chips (multi-page funnel builds only) */}
      <PersonaScopeChips task={task} />

      {/* U116 (E6-2 / ADD-2) — standard-vs-specific comms-audience chip
          (outside-world comms artifacts only; empty-state when absent) */}
      <CommsAudienceChip task={task} />

      {/* Sprint and Due Date */}
      {(task.sprint || task.due_date) && (
        <div className="flex flex-wrap items-center gap-2 mb-3 text-xs text-gray-400">
          {task.sprint && (
            <span className="flex items-center gap-1">
              <span>🏃</span> {task.sprint}
            </span>
          )}
          {task.sprint && task.due_date && (
            <span className="text-gray-300">|</span>
          )}
          {task.due_date && (
            <span className="flex items-center gap-1">
              <span>📅</span> {new Date(task.due_date).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })}
            </span>
          )}
        </div>
      )}

      {/* Description */}
      {task.description && (
        <p className={`text-sm line-clamp-2 leading-relaxed mb-4 ${isCompleted ? 'text-gray-400' : 'text-gray-500'}`}>
          {task.description}
        </p>
      )}

      {/* Block transparency panel — FIX 51a: shared extracted component
          (kanban/BlockedPanel.tsx); renders nothing unless blocked with fields */}
      <BlockedPanel task={task} />

      {/* MR-38 — live phase progress stepper for ALL departments */}
      <div className="mt-2 pt-2 border-t border-gray-50">
        <PhaseStepper
          taskId={task.id}
          preferGeneric={
            canonicalDeptSlug(task.department) !== 'presentations'
          }
        />
      </div>

      {/* Footer */}
      <div className="flex items-center justify-between pt-4 border-t border-gray-50">
        {/* Avatar Stack */}
        <div className="flex -space-x-2">
          {task.assigned_agent ? (
            <>
              <div className={`w-8 h-8 rounded-full border-2 border-white ${getAvatarGradient(0)} flex items-center justify-center text-white text-xs font-bold`}>
                {((task.assigned_agent as { name: string | null }).name ?? '?').charAt(0).toUpperCase()}
              </div>
            </>
          ) : ['backlog', 'inbox', 'planning'].includes(task.status) ? (
            <div className="w-8 h-8 rounded-full border-2 border-white bg-gray-200 flex items-center justify-center text-gray-400 text-xs font-bold">?</div>
          ) : (
            <div
              className="w-8 h-8 rounded-full border-2 border-white bg-orange-100 flex items-center justify-center text-orange-600"
              title="This task is in a working state but has no assigned agent"
              aria-label="Unassigned task warning"
            >
              <AlertTriangle className="w-4 h-4" />
            </div>
          )}
        </div>

        {/* Metrics */}
        <div className="flex items-center gap-3 text-gray-400 text-xs font-medium">
          <div className="flex items-center gap-1">
            <Eye className="w-3.5 h-3.5" />
            <span>{formatDistanceToNow(new Date(task.created_at), { addSuffix: false })}</span>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Model pill (v4.0.1 P0-7).
 *
 * Sibling to the 🧠 persona pill. Renders 🤖 plus the model_registry label
 * (falls back to raw model_id, then to a dimmed "no model" placeholder when
 * the task has not been dispatched yet).
 *
 * IMPORTANT (B1): this shows the model the Command Center RESOLVED/INTENDED for
 * the dispatch, NOT a gateway-confirmed runtime model. The OpenClaw gateway
 * (verified against 2026.5.28) selects the agent's own configured model and
 * exposes no per-dispatch model override to the operator client, so the pill is
 * labeled "intended" to stay honest about what actually ran.
 *
 * Click navigates to /settings/intelligence?focus={model_id} so the operator
 * can drill into pricing/capabilities. Hover shows full name, provider, and
 * cost-per-million if those fields are joined in from model_registry.
 */
function ModelPill({ task }: { task: Task }) {
  const stop = (e: React.MouseEvent) => {
    // Don't let the click bubble up to the card click handler (which opens
    // the TaskModal). The pill is its own affordance.
    e.stopPropagation();
  };

  if (!task.model_id) {
    // CC-024 — nothing resolved yet is not worth a chip on the card face.
    return null;
  }

  const label = task.model_label || task.model_id;
  const tooltip = task.model_label ? `${task.model_label} (${task.model_id})` : task.model_id;

  return (
    <a
      href={`/settings/intelligence?focus=${encodeURIComponent(task.model_id)}`}
      onClick={stop}
      className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-xs font-medium bg-violet-50 text-violet-700 hover:bg-violet-100 transition-colors no-underline"
      title={tooltip}
    >
      🤖 {label}
    </a>
  );
}

// ---------------------------------------------------------------------------
// BugCard -- minimal read-only card for Bug Board lanes (T3-001)
// ---------------------------------------------------------------------------

interface BugCardProps {
  bug: BugTicket;
}

function BugCard({ bug }: BugCardProps) {
  const severityPillStyles: Record<string, string> = {
    'P0 run-dead':             'bg-red-100 text-red-700',
    'P1 degraded':             'bg-amber-100 text-amber-700',
    'P2 cosmetic or latent':   'bg-yellow-50 text-yellow-700',
    'P3 improvement':          'bg-blue-50 text-blue-600',
  };

  return (
    <div className="bg-white rounded-xl border border-gray-100 p-3 lg:p-4 shadow-sm hover:shadow-md transition-shadow">
      <div className="flex items-start gap-2 mb-2">
        <span className="text-xs font-mono text-gray-400 shrink-0">{bug.id}</span>
        <span
          className={`text-xs font-semibold px-2 py-0.5 rounded-full shrink-0 ${severityPillStyles[bug.severity] ?? 'bg-gray-100 text-gray-600'}`}
        >
          {bug.severity}
        </span>
      </div>
      <p className="text-sm font-medium text-gray-800 leading-snug mb-2 line-clamp-3">{bug.symptom}</p>
      <div className="flex flex-wrap gap-1.5 text-xs text-gray-500">
        <span className="bg-gray-50 px-2 py-0.5 rounded-md">{bug.reporter_department}</span>
        {bug.client_slug && (
          <span className="bg-gray-50 px-2 py-0.5 rounded-md">{bug.client_slug}</span>
        )}
      </div>
      {bug.recurrence_count > 0 && (
        <div className="mt-2 text-xs text-amber-600 font-medium">
          Recurrence #{bug.recurrence_count}
        </div>
      )}
    </div>
  );
}
