/**
 * SOP department filing — the ONE place a `sops` row's department identity is
 * decided (DEC8 WS6, spec Part 3 WS6 item 3).
 *
 * Before this module the `sops.department` column carried the SPECIALTY a
 * procedure belonged to, spelled however the writer felt like spelling it
 * (`Sales`, `sales`, `billing`, `billing-finance`, ...). Migration 188 moves
 * every row into its ten-department home and keeps all four identities:
 *
 *   department_original  the spelling exactly as it was written (never lost)
 *   specialty            lower-cased + shipped aliases applied, or the
 *                        client's own spelling when the name is not shipped
 *   home_department      the shipped department id, `general`, or `custom`
 *   department           the home for the ten departments + general; the
 *                        client's own spelling for a custom department
 *
 * EVERY writer of the `sops` table computes these four values through
 * `sopDepartmentFields()` so a new row can never bring the double spellings
 * back. Readers that used `department` to mean the specialty read `specialty`
 * instead (see tickets/WS6-readers.txt).
 *
 * The shipped table is the vendored byte copy of Onboarding's
 * `department-groups.json` (the same one `department-groups.ts` resolves), so
 * there is exactly one source of truth and no second list to drift.
 */
import rawGroups from '@/lib/routing/department-groups.json';
import { departmentOf, DEPARTMENT_ORDER, GENERAL_DEPARTMENT } from '@/lib/routing/department-groups';

interface GroupsFileShape {
  aliases: Record<string, string>;
}

const ALIASES = (rawGroups as unknown as GroupsFileShape).aliases ?? {};

/** The eleven shipped department ids (ten + General). A row whose identity IS
 *  one of these is already filed: specialty and home are itself. */
export const SOP_HOME_DEPARTMENT_IDS: ReadonlySet<string> = new Set<string>([
  ...DEPARTMENT_ORDER,
  GENERAL_DEPARTMENT.id,
]);

/** The four department-identity columns every `sops` write must carry. */
export interface SopDepartmentFields {
  /** The home department id for a shipped identity, else the client's own spelling. */
  department: string | null;
  /** The identity exactly as the writer supplied it. */
  department_original: string | null;
  /** Lower-cased + shipped aliases applied, or the client's own spelling. */
  specialty: string | null;
  /** The shipped department id, `general`, `custom`, or null for an unassigned row. */
  home_department: string | null;
}

const EMPTY_FIELDS: SopDepartmentFields = {
  department: null,
  department_original: null,
  specialty: null,
  // An unassigned row is still FILED (spec check P2: zero rows with an empty
  // home_department). `custom` is the migration's own word for "not in the
  // shipped table", so a writer and migration 188 agree on every row.
  home_department: 'custom',
};

/**
 * Resolve the four department fields for one written identity.
 *
 * Rules (frozen in spec Part 3 WS6 item 1, mirrored by migration 188):
 *  - an identity that IS one of the eleven department ids is filed as itself;
 *  - otherwise lower-case it and apply the two shipped aliases (`billing` ->
 *    `billing-finance`, `legal-compliance` -> `legal`); if the result names a
 *    shipped identity, that is the specialty and its department is the home;
 *  - a name the shipped table does not know is the client's own: specialty is
 *    exactly what was written and the home is `custom` (department keeps the
 *    client's spelling, untouched);
 *  - an empty identity writes no department and no specialty, but IS filed
 *    under `custom` — check P2 ("zero rows with an empty home_department") is a
 *    box check, and a writer must never create the row that fails it.
 */
export function sopDepartmentFields(written: string | null | undefined): SopDepartmentFields {
  if (typeof written !== 'string') return { ...EMPTY_FIELDS };
  const original = written;
  if (!original.trim()) return { ...EMPTY_FIELDS };

  const lower = original.trim().toLowerCase();
  const aliased = ALIASES[lower] ?? lower;

  if (SOP_HOME_DEPARTMENT_IDS.has(aliased)) {
    return { department: aliased, department_original: original, specialty: aliased, home_department: aliased };
  }

  const home = departmentOf(aliased);
  if (home === 'custom') {
    // A client's own department: specialty keeps the written spelling and the
    // department column is left exactly as written — never refiled.
    return { department: original, department_original: original, specialty: original, home_department: 'custom' };
  }
  return { department: home, department_original: original, specialty: aliased, home_department: home };
}

/** Read-side resolver: the identity a reader that means "the specialty" must
 *  compare — `specialty` once migration 188 has filed the row, the legacy
 *  `department` value before it (and for a row written by an older build). */
export function sopSpecialtyOf(row: {
  specialty?: string | null;
  department?: string | null;
}): string | null {
  if (typeof row.specialty === 'string' && row.specialty.trim()) return row.specialty;
  return typeof row.department === 'string' ? row.department : null;
}
