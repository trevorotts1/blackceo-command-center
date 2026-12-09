import { screenDepartmentOf, DEPARTMENTS, GENERAL_DEPARTMENT } from '@/lib/routing/department-groups';

/* UI-08 logic lives here, not in page.tsx: Next 16 route files may only export
 * the page component and its route metadata. */

/**
 * UI-08: show the SOP's home department label.
 *
 * Since migration 188 (WS6) the row carries its home in `home_department` —
 * one of the ten ids, `general`, or `custom` — and its craft in `specialty`.
 * A row written before the move (or by a not-yet-upgraded writer) still carries
 * the pre-move identity in `department`, so this accepts any of those.
 *
 * Order matters: a HOME ID (`marketing-growth`) is not an entry in the
 * identity lists the shipped map resolves (only its specialties are), so a
 * direct DEPARTMENTS match runs first. Anything else goes through
 * `screenDepartmentOf`, exactly as before. An identity nothing knows is
 * `Custom`; nothing is invented.
 */
export function homeDepartmentLabel(department: string | null | undefined): string {
  const identity = typeof department === 'string' ? department.trim() : '';
  if (identity.length === 0) return 'unassigned';
  const lowered = identity.toLowerCase();

  // 1. Already a home department id?
  const direct = DEPARTMENTS.find((d) => d.id === lowered);
  if (direct) return direct.label;
  if (lowered === GENERAL_DEPARTMENT.id) return GENERAL_DEPARTMENT.label;
  if (lowered === 'custom') return 'Custom';

  // 2. A pre-move identity (specialty, client name, old slug).
  const id = screenDepartmentOf(identity);
  if (id === 'general') return GENERAL_DEPARTMENT.label;
  return DEPARTMENTS.find((d) => d.id === id)?.label ?? 'Custom';
}
