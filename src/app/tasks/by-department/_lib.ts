import { screenDepartmentOf, groupedDepartments } from '@/lib/routing/department-groups';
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
