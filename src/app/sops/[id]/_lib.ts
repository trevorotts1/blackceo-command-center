import { screenDepartmentOf, DEPARTMENTS } from '@/lib/routing/department-groups';

/* UI-08 logic lives here, not in page.tsx: Next 16 route files may only export
 * the page component and its route metadata. */

/**
 * UI-08: show the SOP's home department. The SOP row carries its owning
 * specialty identity in `department`; `departmentOf` resolves that identity to
 * exactly one of the ten home departments. An SOP with no department is
 * unassigned, and an identity the shipped map does not know is custom — we
 * never invent a home. The SOP key (id/slug) and its link are unchanged.
 */
export function homeDepartmentLabel(department: string | null | undefined): string {
  const identity = typeof department === 'string' ? department.trim() : '';
  if (identity.length === 0) return 'unassigned';
  const id = screenDepartmentOf(identity);
  return DEPARTMENTS.find((d) => d.id === id)?.label ?? 'Custom';
}
