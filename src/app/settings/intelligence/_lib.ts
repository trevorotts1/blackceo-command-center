import { DEPARTMENTS, screenDepartmentOf } from '@/lib/routing/department-groups';
import { canonicalDeptSlug } from '@/lib/routing/canonical-slug';

/* UI-09 logic lives here, not in page.tsx: Next 16 route files may only export
 * the page component and its route metadata.
 *
 * Grouping is display-only. Every setting key below still reads
 * `${dept.id}:dept:<setting>` / `${dept.id}:${role.id}:<setting>`, so no
 * setting moves; the same cards are rendered under the same department. */

export interface DepartmentSection<T> {
  id: string;
  label: string;
  departments: T[];
}

export function groupDepartmentsByHome<T extends { id: string; slug?: string }>(
  departments: T[],
): { groups: DepartmentSection<T>[]; custom: T[] } {
  const byHome = new Map<string, T[]>();
  const custom: T[] = [];
  for (const dept of departments) {
    const home = screenDepartmentOf(canonicalDeptSlug(dept.slug || dept.id));
    if (home === 'custom') {
      custom.push(dept);
      continue;
    }
    const bucket = byHome.get(home) ?? [];
    bucket.push(dept);
    byHome.set(home, bucket);
  }
  const groups = DEPARTMENTS.map((d) => ({
    id: d.id,
    label: d.label,
    departments: byHome.get(d.id) ?? [],
  })).filter((g) => g.departments.length > 0);
  return { groups, custom };
}
