import {
  GENERAL_DEPARTMENT,
  departmentOf,
  groupedDepartments,
  specialtiesOf,
  screenDepartmentOf,
} from '@/lib/routing/department-groups';
import { canonicalDeptSlug } from '@/lib/routing/canonical-slug';

/* UI-04 logic lives here, not in page.tsx: Next 16 route files may only export
 * the page component and its route metadata. */

export interface Workspace {
  id: string;
  name: string;
  description: string;
  slug?: string;
  icon?: string;
  sort_order?: number;
  /** The box's canonical home column (migrations 182/183); '' = a client team. */
  department_group?: string | null;
  head_agent_name?: string | null;
  taskCounts?: { total: number };
  agentCount?: number;
}

export const CUSTOM_TEAMS_LABEL = 'Your custom teams';

export interface DepartmentGroup {
  id: string;
  label: string;
  /** The department's standard specialties, from the WF-09 listing helper. */
  specialties: string[];
  workspaces: Workspace[];
}

/** The group map keys identities by specialty; a workspace slug is one. */
function workspaceIdentity(workspace: Workspace): string {
  const raw = (workspace.slug || workspace.id || '').trim().toLowerCase();
  return raw ? canonicalDeptSlug(raw) : raw;
}

/**
 * WS5 — group workspaces under the TWELVE headings, in screen order: the ten
 * departments, General, then Your custom teams. A workspace's own
 * `department_group` wins when it names one of the eleven; an EMPTY
 * department_group row is a client-created team and is shown under Your custom
 * teams — reported in `emptyGroupIds`, never dropped. A row with no group at
 * all falls back to the slug resolver. Every heading is returned, even empty, so
 * the count of top-level items is always at most twelve.
 */
export function groupWorkspacesByHeading(workspaces: Workspace[]): {
  groups: DepartmentGroup[];
  emptyGroupIds: string[];
} {
  const headingIds = new Set<string>([
    ...groupedDepartments().map((d) => d.id),
    GENERAL_DEPARTMENT.id,
  ]);
  const buckets = new Map<string, Workspace[]>();
  const emptyGroupIds: string[] = [];
  for (const workspace of workspaces) {
    const raw = workspace.department_group;
    const group = (raw ?? '').trim().toLowerCase();
    let home: string;
    if (raw !== null && raw !== undefined && group === '') {
      // An explicitly EMPTY department_group row is a client-created team: shown
      // under Your custom teams and REPORTED, never dropped — whatever its slug.
      home = 'custom';
      emptyGroupIds.push(workspace.id);
    } else if (group) {
      // Z26/B4 — same rule as AgentsSidebar.groupItemsByHeading: a DEPARTMENT
      // id wins outright; a SPECIALTY kept as the group value (`video`,
      // `presentations`, `podcast`) resolves through the one shared map to its
      // logical home instead of falling to Your custom teams. Department ids are
      // matched first because the resolver's table is keyed by specialty.
      if (headingIds.has(group)) {
        home = group;
      } else {
        const resolved = departmentOf(group);
        home = headingIds.has(resolved) ? resolved : 'custom';
      }
    } else {
      // Older payloads carry no department_group column at all: slug resolver.
      const identity = workspaceIdentity(workspace);
      const resolved = departmentOf(identity);
      home = headingIds.has(resolved) ? resolved : 'custom';
    }
    const bucket = buckets.get(home);
    if (bucket) bucket.push(workspace);
    else buckets.set(home, [workspace]);
  }

  const groups: DepartmentGroup[] = [
    ...groupedDepartments().map((department) => ({
      id: department.id,
      label: department.label,
      specialties: department.specialties,
      workspaces: buckets.get(department.id) ?? [],
    })),
    {
      id: GENERAL_DEPARTMENT.id,
      label: GENERAL_DEPARTMENT.label,
      specialties: specialtiesOf(GENERAL_DEPARTMENT.id),
      workspaces: buckets.get(GENERAL_DEPARTMENT.id) ?? [],
    },
    {
      id: 'custom',
      label: CUSTOM_TEAMS_LABEL,
      specialties: [],
      workspaces: buckets.get('custom') ?? [],
    },
  ];
  return { groups, emptyGroupIds };
}

/** Exactly the twelve top-level labels, in screen order. */
export function headingLabels(): string[] {
  return [
    ...groupedDepartments().map((d) => d.label),
    GENERAL_DEPARTMENT.label,
    CUSTOM_TEAMS_LABEL,
  ];
}

/** "Head Of <label>" unless the row's own head agent names one; '' for custom. */
export function headingHead(groupId: string, label: string, workspaces: Workspace[]): string {
  if (groupId === 'custom') return '';
  const named = workspaces.find((w) => (w.head_agent_name ?? '').trim())?.head_agent_name?.trim();
  return named || `Head Of ${label}`;
}

/**
 * The roster's agent count from a `/api/departments` payload — the configured
 * roster's size (`openclaw.json` `agents.entries` / `agents.list`; see the
 * route's `rosterAgentCount`). null when the payload does not declare it: an
 * honest gap, never the specialty count.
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

/**
 * Group workspaces under their home department, in the ten-department order.
 * A client-created workspace (no shipped home) lands in "Your custom teams".
 */
export function groupWorkspacesByDepartment(workspaces: Workspace[]): DepartmentGroup[] {
  const buckets = new Map<string, Workspace[]>();
  for (const workspace of workspaces) {
    const id = screenDepartmentOf(workspaceIdentity(workspace));
    const bucket = buckets.get(id);
    if (bucket) bucket.push(workspace);
    else buckets.set(id, [workspace]);
  }

  const listing = groupedDepartments();
  const groups: DepartmentGroup[] = [];
  for (const department of listing) {
    const members = buckets.get(department.id);
    if (members && members.length > 0) {
      groups.push({
        id: department.id,
        label: department.label,
        specialties: department.specialties,
        workspaces: members,
      });
    }
  }
  const custom = buckets.get('custom');
  if (custom && custom.length > 0) {
    groups.push({
      id: 'custom',
      label: CUSTOM_TEAMS_LABEL,
      specialties: [],
      workspaces: custom,
    });
  }
  return groups;
}
