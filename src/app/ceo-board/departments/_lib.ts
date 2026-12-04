import { DEPARTMENTS, departmentOf, specialtiesOf } from '@/lib/routing/department-groups';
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
  /** The department's standard specialties (30 in total across the ten). */
  specialties: string[];
  /** Active identities this department owns, in list order. */
  active: string[];
}

export interface DepartmentRollUpResult {
  departments: DepartmentRollUp[];
  /** Active identities that home to none of the ten (client-created). */
  custom: string[];
}

/** The 30 standard floor specialties, in department order. */
export function standardSpecialties(): string[] {
  return DEPARTMENTS.flatMap((department) => specialtiesOf(department.id));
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

  const departments = DEPARTMENTS.map((department) => ({
    ...department,
    specialties: specialtiesOf(department.id),
    active: resolved.filter((identity) => departmentOf(identity) === department.id),
  }));
  const custom = resolved.filter((identity) => departmentOf(identity) === 'custom');
  return { departments, custom };
}
