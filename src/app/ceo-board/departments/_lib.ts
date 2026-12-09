import {
  DEPARTMENTS,
  GENERAL_DEPARTMENT,
  departmentOf,
  groupedDepartments,
  screenDepartmentOf,
  specialtiesOf,
} from '@/lib/routing/department-groups';
import { canonicalDeptSlug } from '@/lib/routing/canonical-slug';
import groupsFile from '@/lib/routing/department-groups.json';

/* UI-07 logic lives here, not in page.tsx: Next 16 route files may only export
 * the page component and its route metadata. */

/** The two verified aliases vendored with the group map (CC-01). */
const IDENTITY_ALIASES: Record<string, string> =
  (groupsFile as { aliases?: Record<string, string> }).aliases ?? {};

export interface DepartmentRollUp {
  id: string;
  label: string;
  /** The department's standard specialties (29 in total across the ten; General Task, the 30th, sits in `general`). */
  specialties: string[];
  /** Active identities this department owns, in list order. */
  active: string[];
}

export interface DepartmentRollUpResult {
  departments: DepartmentRollUp[];
  /** Active identities that home to none of the ten (client-created). */
  custom: string[];
}

/* ================================================================== *
 * WS5 step 2 — the twelve top-level headings, on every department screen.
 *
 * Ten departments + General + "Your custom teams": exactly the labels Trevor
 * ordered. A specialty is NEVER a top-level card; it sits under exactly one of
 * the twelve (General Task under General, not Operations). The head line is
 * "Head Of <label>" unless the roster names the head; custom teams have no
 * single head, so their head is '' and no fabricated title is rendered.
 * ================================================================== */

export const CUSTOM_TEAMS_LABEL = 'Your custom teams';

export interface DepartmentHeading {
  id: string;
  label: string;
  /** "Head Of <label>" or the roster's own head name; '' for custom teams. */
  head: string;
  /** The department's shipped specialties (empty for custom teams). */
  specialties: string[];
  /** Active identities that home to this heading. */
  active: string[];
}

export type HeadsByGroup = Readonly<Record<string, string | null | undefined>>;

/** The twelve headings, in screen order: ten, then General, then custom. */
export function departmentHeadingLabels(): { id: string; label: string }[] {
  return [...DEPARTMENTS, GENERAL_DEPARTMENT, { id: 'custom', label: CUSTOM_TEAMS_LABEL }];
}

export function headOfLabel(label: string): string {
  return `Head Of ${label}`;
}

function dedupeIdentities(active: readonly string[]): string[] {
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const raw of active) {
    if (typeof raw !== 'string') continue;
    const identity = raw.trim();
    if (!identity) continue;
    const canonical = canonicalDeptSlug(IDENTITY_ALIASES[identity] ?? identity);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    resolved.push(canonical);
  }
  return resolved;
}

/**
 * Roll active identities up under the TWELVE headings. Every active identity
 * appears under exactly one heading; an identity none of the eleven departments
 * owns is a client-created team under "Your custom teams".
 */
export function departmentHeadings(
  active: readonly string[],
  heads: HeadsByGroup = {},
): DepartmentHeading[] {
  const resolved = dedupeIdentities(active);
  return departmentHeadingLabels().map(({ id, label }) => {
    const isCustom = id === 'custom';
    return {
      id,
      label,
      head: isCustom ? '' : (heads[id] ?? '').trim() || headOfLabel(label),
      specialties: isCustom ? [] : specialtiesOf(id),
      active: resolved.filter((identity) => departmentOf(identity) === id),
    };
  });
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
  const value = (departmentsPayload as { roster_agent_count?: unknown } | null | undefined)?.roster_agent_count;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value;
  return null;
}

/** Head titles by department group from a `/api/departments` payload. */
export function headsByGroup(payload: unknown): Record<string, string | null> {
  const rows = (payload as { departments?: unknown } | null | undefined)?.departments;
  const out: Record<string, string | null> = {};
  if (!Array.isArray(rows)) return out;
  for (const row of rows as { department?: unknown; headTitle?: unknown }[]) {
    const group = typeof row?.department === 'string' ? row.department : '';
    const title = typeof row?.headTitle === 'string' ? row.headTitle.trim() : '';
    if (group && title) out[group] = title;
  }
  return out;
}

/** The 29 standard specialties the ten cards hold, in department order (WF-09 listing; General Task is the 30th, in `general`). */
export function standardSpecialties(): string[] {
  return groupedDepartments().flatMap((department) => department.specialties);
}

/**
 * Roll the active identities up under the ten departments. Always returns all
 * ten, in order, so the screen is a ten department view even when a
 * department has nothing active. Every active identity appears exactly once:
 * under one department, or under `custom` when it was created on the box.
 */
export function rollUpDepartments(active: readonly string[]): DepartmentRollUpResult {
  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const raw of active) {
    if (typeof raw !== 'string') continue;
    const identity = raw.trim();
    if (!identity) continue;
    const canonical = canonicalDeptSlug(IDENTITY_ALIASES[identity] ?? identity);
    if (seen.has(canonical)) continue;
    seen.add(canonical);
    resolved.push(canonical);
  }

  const departments = groupedDepartments().map((department) => ({
    ...department,
    active: resolved.filter((identity) => screenDepartmentOf(identity) === department.id),
  }));
  const custom = resolved.filter((identity) => screenDepartmentOf(identity) === 'custom');
  return { departments, custom };
}
