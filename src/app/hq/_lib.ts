import type { HqDepartment } from '@/lib/hq/types';

/* UI-10 logic lives here, not in page.tsx: Next 16 route files may only export
 * the page component and its route metadata. */

export type HqDepartmentSummaryTile = {
  id: string;
  slug: string;
  name: string;
  headName: string | null;
  agentCount: number;
  workingCount: number;
  activeTaskCount: number;
};

/**
 * One summary tile per department, in roster order. The head is the agent the
 * department names, falling back to the agent flagged `isHead` (and `null` when
 * neither is present — never an invented label). Active tasks are counted by
 * distinct task id, so a task shared by two agents is not double-counted.
 */
export function hqDepartmentSummaryTiles(roster: HqDepartment[]): HqDepartmentSummaryTile[] {
  return roster.map((department) => {
    const head =
      department.agents.find((agent) => agent.id === department.headAgentId) ??
      department.agents.find((agent) => agent.isHead) ??
      null;
    const activeTaskIds = new Set<string>();
    let workingCount = 0;
    for (const agent of department.agents) {
      if (agent.status === 'working' || agent.status === 'busy') workingCount += 1;
      for (const taskId of agent.activeTaskIds) activeTaskIds.add(taskId);
    }
    return {
      id: department.id,
      slug: department.slug,
      name: department.name,
      headName: head ? head.displayName : null,
      agentCount: department.agents.length,
      workingCount,
      activeTaskCount: activeTaskIds.size,
    };
  });
}
