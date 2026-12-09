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
import { canonicalDeptSlug } from '@/lib/routing/canonical-slug';

/**
 * The shipped table, read locally — the SAME rule `departments.config.ts`
 * follows (its LOCAL_LOOKUP note, `:114-118`): importing
 * `department-groups.ts` from a module that `src/lib/db/migrations.ts` pulls in
 * changes the Next route module's webpack chunk grouping and strands
 * `src/app/api/interview/canonical-departments/route.ts` with a strict export
 * guard TS2344 the production build cannot satisfy. This module IS in the
 * migrations graph (migration 188 calls `sopDepartmentFields`), so the import
 * edge must not exist. The two lists below are generated from the vendored JSON
 * and kept equal to `department-groups.ts` by
 * `tests/unit/ws6-sops-department-filing.test.ts`.
 */
interface GroupsFileShape {
  aliases: Record<string, string>;
  departments: Record<string, { id: string; label: string; specialties: string[]; industry: string[]; library_only: string[]; compatibility: string[] }>;
}

const GROUPS = rawGroups as unknown as GroupsFileShape;

const ALIASES: Record<string, string> = GROUPS.aliases ?? {};

/** The eleven shipped department ids (ten + General), master-document order. */
const SHIPPED_DEPARTMENT_ORDER = [
  'leadership-planning',
  'marketing-growth',
  'sales-partnerships',
  'creative-media',
  'technology-automation',
  'customer-success',
  'operations-delivery',
  'finance-legal',
  'quality-reliability',
  'personal-assistance',
] as const;

/** A row whose identity IS one of these is already filed: specialty and home are itself. */
export const SOP_HOME_DEPARTMENT_IDS: ReadonlySet<string> = new Set<string>([
  ...SHIPPED_DEPARTMENT_ORDER,
  'general',
]);

/** identity -> home department id, built from the vendored JSON exactly as `department-groups.ts` does. */
const HOME_LOOKUP: Record<string, string> = (() => {
  const table: Record<string, string> = {};
  for (const [deptId, dept] of Object.entries(GROUPS.departments)) {
    for (const listName of ['specialties', 'industry', 'library_only', 'compatibility'] as const) {
      for (const identity of dept[listName] ?? []) {
        if (identity in table && table[identity] !== deptId) {
          throw new Error(`identity ${JSON.stringify(identity)} has two homes: ${table[identity]} and ${deptId}`);
        }
        table[identity] = deptId;
      }
    }
  }
  return table;
})();

/** The home department for an identity, or 'custom' when the shipped table does not know it.
 *  Same three steps as `department-groups.ts`'s `departmentOf`: exact lookup on the
 *  alias-resolved identity, then the slug normalizer so a legacy spelling
 *  (`dept-marketing`, `ceo`) lands on the same home the task screens give it. */
function homeDepartmentOf(identity: string): string {
  const resolved = ALIASES[identity] ?? identity;
  const exact = HOME_LOOKUP[resolved];
  if (exact) return exact;
  const canonical = canonicalDeptSlug(identity);
  return HOME_LOOKUP[ALIASES[canonical] ?? canonical] ?? 'custom';
}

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

  const home = homeDepartmentOf(aliased);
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
