/**
 * Role-library bridge — ingest the Skill-23 on-disk SOP library into the
 * Command Center `sops` table.
 *
 * BACKGROUND (audit gaps SOP-1 / SOP-2)
 * -------------------------------------
 * The Command Center carries two SOP layers that historically shared no key:
 *
 *   LAYER 1 — the 23 department-level "starter" SOPs seeded from
 *             src/lib/sops-seed.ts into the `sops` table (department-keyed,
 *             no role). These power the board's Triad Rule out of the box.
 *
 *   LAYER 2 — the per-ROLE on-disk how-to.md files the agents actually run,
 *             emitted by the ZHC build at
 *               <workspace>/departments/<dept>/<NN-role>/how-to.md
 *             (the role folder's full operating procedure, often instantiated
 *             from the pre-written role-library).
 *
 * Nothing synced the two, so an operator browsing the CC SOP library saw 23
 * generic starter SOPs while the agents on disk operated from a different,
 * larger, role-specific set. This module bridges Layer 2 -> Layer 1: it walks
 * a departments tree, parses each role's how-to.md, and UPSERTS it into the
 * `sops` table tagged with `department`, `role`, and `source='role-library'`.
 *
 * SAFETY CONTRACT
 * ---------------
 *   - Stable key: every imported row uses slug `role-library:<dept>/<role>`,
 *     so re-running upserts the SAME row instead of duplicating.
 *   - Never duplicates: idempotent on that slug (UPDATE on hit, INSERT on miss).
 *   - Never deletes user-authored SOPs: only rows with source='role-library'
 *     are ever written/replaced. Starter, hand-authored, and learning-loop
 *     SOPs (source IS NULL) are untouched.
 *   - Pruning is opt-in (pruneMissing) and STILL only soft-deletes rows whose
 *     source='role-library' that no longer exist on disk — never NULL-source.
 *
 * Framework-light: pure functions on top of the db helpers so the API route,
 * the standalone script, and tests can all reuse them.
 */
import { v4 as uuidv4 } from 'uuid';
import { isTestResidueIngestSlug } from './test-residue';
import os from 'node:os';
import path from 'node:path';
import {
  safeReaddirNames,
  safeReadFileUtf8,
  safeIsDir,
  safeStatSync,
} from './fs/safe-fs';
import { queryAll, queryOne, run, transaction } from '@/lib/db';
import type { SOPStep } from '@/lib/sops';
import { sopDepartmentFields } from '@/lib/sop-departments';

export const ROLE_LIBRARY_SOURCE = 'role-library';

/** Default workspace path, same env var the auto-replace module uses. */
const WORKSPACE_BASE = process.env.OPENCLAW_WORKSPACE_PATH || '/data/.openclaw/workspace';

/**
 * Parent roots the Skill-23 floor materializes per-company ZHC folders under,
 * each holding a `<slug>/departments/` tree of role how-to.md files. Coordinated
 * with build-workforce.py (MASTER_FILES_DIR / the canonical zero-human-company
 * roots). Used ONLY to fill the default when nothing explicit is provided.
 */
function zeroHumanCompanyRoots(): string[] {
  const roots: string[] = [];
  const masterFiles = (process.env.MASTER_FILES_DIR || '').trim();
  if (masterFiles) roots.push(path.join(masterFiles, 'zero-human-company'));
  roots.push(
    // SAFE, non-TCC canonical root FIRST (mirrors migrations.ts) so a fixed
    // install resolves here and never probes a protected dir.
    path.join(os.homedir(), '.openclaw', 'master-files', 'zero-human-company'),
    // LEGACY ~/Downloads root (TCC-protected) — read ONLY via the never-blocking
    // safe-fs helpers below so an un-migrated box cannot freeze on it.
    path.join(os.homedir(), 'Downloads', 'openclaw-master-files', 'zero-human-company'),
    '/data/openclaw-master-files/zero-human-company',
    path.join(os.homedir(), 'clawd', 'zero-human-company')
  );
  return roots;
}

/** Newest <root>/<slug>/departments tree across all ZHC roots, or null. */
function newestZhcDepartmentsTree(): string | null {
  let best: { p: string; mtime: number } | null = null;
  for (const root of zeroHumanCompanyRoots()) {
    // safeReaddirNames never blocks the event loop on a TCC-gated / network root.
    for (const slug of safeReaddirNames(root)) {
      const tree = path.join(root, slug, 'departments');
      const st = safeStatSync(tree);
      if (!st || !st.isDirectory()) continue;
      if (!best || st.mtimeMs > best.mtime) best = { p: tree, mtime: st.mtimeMs };
    }
  }
  return best ? best.p : null;
}

/**
 * Resolve the departments/ tree to scan. Order of precedence:
 *   1. explicit `departmentsPath` argument           (honored verbatim)
 *   2. ROLE_LIBRARY_PATH env var                      (honored verbatim)
 *   3. existence-aware default — the FIRST tree that actually exists among:
 *        a. $ZERO_HUMAN_COMPANY_DIR/departments       (explicit company folder)
 *        b. <OPENCLAW_WORKSPACE_PATH>/departments      (the historic default —
 *           keeps every box that already works untouched)
 *        c. the newest zero-human-company/<slug>/departments the floor wrote
 *   4. else the historic default string verbatim, so the reported path and the
 *      tolerant "missing dir → []" behavior are unchanged.
 *
 * Branches 1 and 2 are returned verbatim WITHOUT an existence check (tests and
 * operator overrides may legitimately point at a not-yet-populated path). Only
 * the DEFAULT is existence-aware, and only via NEW candidates that are unset on
 * existing boxes — so this is additive and cannot regress a working install.
 */
export function resolveDepartmentsPath(departmentsPath?: string | null): string {
  if (departmentsPath && departmentsPath.trim()) return departmentsPath.trim();
  if (process.env.ROLE_LIBRARY_PATH && process.env.ROLE_LIBRARY_PATH.trim()) {
    return process.env.ROLE_LIBRARY_PATH.trim();
  }

  // SHORT-CIRCUIT (Layer 2 of the TCC fix, identical to
  // resolveDepartmentsConfigPath in migrations.ts): return the first existing
  // tree in priority order and NEVER build the newest-ZHC discovery scan (which
  // reaches ~/Downloads) unless the higher-priority candidates all miss.
  const workspaceDefault = path.join(WORKSPACE_BASE, 'departments');
  const explicitCompany = (process.env.ZERO_HUMAN_COMPANY_DIR || '').trim();
  if (explicitCompany) {
    const cand = path.join(explicitCompany, 'departments');
    if (isDir(cand)) return cand;
  }
  if (isDir(workspaceDefault)) return workspaceDefault;
  // Only now (LAZY) run the discovery scan across the ZHC roots.
  const newest = newestZhcDepartmentsTree();
  if (newest && isDir(newest)) return newest;
  return workspaceDefault;
}

export interface RoleHowTo {
  department: string; // dept folder slug
  role: string; // role folder slug (numeric prefix stripped)
  roleDirName: string; // raw folder name e.g. "03-appointment-setter"
  filePath: string;
  markdown: string;
}

export interface ImportedSOPSummary {
  slug: string;
  department: string;
  role: string;
  name: string;
  action: 'inserted' | 'updated' | 'skipped';
  reason?: string;
}

export interface ImportResult {
  departments_path: string;
  scanned_roles: number;
  inserted: number;
  updated: number;
  skipped: number;
  pruned: number;
  items: ImportedSOPSummary[];
}

// ---------- discovery ----------

function isDir(p: string): boolean {
  // safeIsDir: fast direct stat on non-protected paths; bounded on network/
  // removable volumes. stat() itself is measured-safe on TCC dirs.
  return safeIsDir(p);
}

/** Strip a leading "NN-" numeric prefix from a role folder name. */
function normalizeRoleSlug(folderName: string): string {
  return folderName.replace(/^\d+[-_]/, '').trim();
}

/**
 * Walk a departments tree and collect every role's how-to. TWO layouts are
 * legitimate during the move to ten departments (FABLE-PLAN § WF-08):
 *
 *   FLAT (old)      <departments>/<specialty>/<NN-role>/how-to.md
 *   NESTED (new)    <departments>/<department>/<specialty>/<NN-role>/how-to.md
 *
 * A half-migrated tree carries both at once, so each child is classified by
 * what it actually holds: a `how-to.md` of its own makes it a ROLE; a
 * grandchild holding one makes it a SPECIALTY under a department. A role seen
 * in both spellings is emitted ONCE (first deterministic path wins) — the SOP
 * key stays `role-library:<specialty>/<role>`, so the migrated tree produces
 * exactly the same rows, ids included.
 *
 * Tolerant of missing folders / files — a role with no how-to.md is simply
 * skipped (not an error).
 */
export function discoverRoleHowTos(departmentsPath: string): RoleHowTo[] {
  const out: RoleHowTo[] = [];
  if (!isDir(departmentsPath)) return out;

  const seenSlugs = new Set<string>();

  const emit = (specialty: string, roleDirName: string, howToPath: string, markdown: string) => {
    const role = normalizeRoleSlug(roleDirName);
    const slug = roleLibrarySlug(specialty, role);
    if (seenSlugs.has(slug)) {
      console.log(`[role-library-import] Skipping duplicate ${slug} (already seen in another layout)`);
      return;
    }
    seenSlugs.add(slug);
    out.push({ department: specialty, role, roleDirName, filePath: howToPath, markdown });
  };

  const readHowTo = (roleDir: string): string | null => {
    const markdown = safeReadFileUtf8(path.join(roleDir, 'how-to.md'));
    if (markdown == null || !markdown.trim()) return null;
    return markdown;
  };

  // Deterministic order, so "first wins" never depends on the filesystem.
  const names = (p: string) => safeReaddirNames(p).sort();

  for (const topName of names(departmentsPath)) {
    const topDir = path.join(departmentsPath, topName);
    if (!isDir(topDir)) continue;
    const topSpecialty = topName.replace(/-dept$/, '');

    // C8 INGEST GUARD — never ingest a leftover test/fixture department
    // DIRECTORY back into `sops`. EXACT slug match only (see ./test-residue.ts).
    //
    // Checked against BOTH the raw directory name and the `-dept`-stripped
    // department value, because this loop strips the suffix: the on-disk
    // `smoke-test-dept/` folder would otherwise land in the DB as
    // department='smoke-test'. The un-isolated QC harness left that directory in
    // the real departments tree, so WITHOUT this guard every converge re-creates
    // the SOP rows from disk and converge's own residue assertion 500s on rows
    // converge itself just ingested — a permanent brick that no migration can
    // clear, since the source is the filesystem, not the DB. A real client dept
    // ("testing-lab", "contest-dept") is never on the allowlist and ingests
    // normally.
    if (isTestResidueIngestSlug(topName) || isTestResidueIngestSlug(topSpecialty)) {
      console.log(
        `[role-library-import] Skipping "${topName}/" — test/fixture residue directory (C8); never ingested into sops`,
      );
      continue;
    }

    for (const childName of names(topDir)) {
      const childDir = path.join(topDir, childName);
      if (!isDir(childDir)) continue;

      // FLAT: this child IS a role of topSpecialty.
      const direct = readHowTo(childDir);
      if (direct != null) {
        emit(topSpecialty, childName, path.join(childDir, 'how-to.md'), direct);
        continue;
      }

      // NESTED: this child is a specialty whose children are roles.
      const specialty = childName.replace(/-dept$/, '');
      if (isTestResidueIngestSlug(childName) || isTestResidueIngestSlug(specialty)) {
        console.log(
          `[role-library-import] Skipping "${topName}/${childName}/" — test/fixture residue specialty (C8)`,
        );
        continue;
      }
      for (const roleName of names(childDir)) {
        const roleDir = path.join(childDir, roleName);
        if (!isDir(roleDir)) continue;
        const markdown = readHowTo(roleDir);
        if (markdown == null) continue; // no how-to.md in this role folder
        emit(specialty, roleName, path.join(roleDir, 'how-to.md'), markdown);
      }
    }
  }
  return out;
}

// ---------- parsing ----------

/** First markdown H1/H2 as the doc title, else the role slug humanized. */
function extractTitle(markdown: string, fallback: string): string {
  const h1 = markdown.match(/^#\s+(.+)$/m);
  if (h1) return h1[1].trim();
  const h2 = markdown.match(/^##\s+(.+)$/m);
  if (h2) return h2[1].trim();
  return fallback
    .split(/[-_]/)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

/**
 * Extract SOP steps from a how-to.md. Strategy, in order:
 *   1. If a "Section 9" / "## 9" / "SOPs" heading exists, treat every `### SOP
 *      9.x` (or `### <title>`) subheading under it as one step.
 *   2. Otherwise, use the document's `##`/`###` headings (excluding the title)
 *      as steps.
 *   3. Otherwise, fall back to a single "Follow how-to.md" step.
 *
 * The first non-empty paragraph under each heading becomes that step's
 * success_criteria hint. Always returns at least one step so the row passes the
 * sops table's NOT NULL `steps` and the parseAndValidateSteps contract.
 */
export function extractStepsFromHowTo(markdown: string, roleName: string): SOPStep[] {
  const lines = markdown.split('\n');

  // Find a Section-9 / SOPs anchor. The "9" alternatives are deliberately
  // tight: a heading is only treated as the SOP section anchor when the 9 is a
  // genuine SECTION NUMBER — i.e. "9" followed by a section delimiter (".", ":",
  // ")", "-") and/or an SOP-ish word — never a heading that merely *starts* with
  // "9 " (e.g. "## 9 things to know"), which would silently hijack the parse and
  // drop the real first step. Recognized forms:
  //   "Section 9", "Section 9: SOPs"
  //   "9. ...", "9: ...", "9) ...", "9 - SOPs", "9 SOP(s)", "9 Standard Operating..."
  //   "SOP" / "SOPs" / "Standard Operating Procedure(s)" headings
  const SOP_SECTION_ANCHOR =
    /^#{1,3}\s+(section\s*9\b|9\s*[.:)]|9\s+[-–—]\s|9\s+(sops?\b|standard\s+operating)|sops?\b|standard\s+operating\s+procedures?\b)/i;
  let sopSectionStart = -1;
  for (let i = 0; i < lines.length; i++) {
    if (SOP_SECTION_ANCHOR.test(lines[i])) {
      sopSectionStart = i;
      break;
    }
  }

  const headings: { level: number; text: string; lineIdx: number }[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^(#{2,4})\s+(.+)$/);
    if (m) headings.push({ level: m[1].length, text: m[2].trim(), lineIdx: i });
  }

  // Pick the heading set to turn into steps.
  let stepHeadings: { text: string; lineIdx: number }[];
  if (sopSectionStart >= 0) {
    // headings strictly after the Section-9 anchor that are deeper than it
    const anchorLevel = (lines[sopSectionStart].match(/^(#{1,3})/) || ['', '##'])[1].length;
    stepHeadings = headings
      .filter((h) => h.lineIdx > sopSectionStart && h.level > anchorLevel)
      .map((h) => ({ text: h.text, lineIdx: h.lineIdx }));
    if (stepHeadings.length === 0) {
      // Section 9 with no subheadings — fall back to all body headings.
      stepHeadings = headings.filter((h) => h.lineIdx !== 0).map((h) => ({ text: h.text, lineIdx: h.lineIdx }));
    }
  } else {
    stepHeadings = headings.map((h) => ({ text: h.text, lineIdx: h.lineIdx }));
  }

  // Drop a heading that duplicates the doc title (first H1).
  const titleText = extractTitle(markdown, roleName).toLowerCase();
  stepHeadings = stepHeadings.filter((h) => h.text.toLowerCase() !== titleText);

  if (stepHeadings.length === 0) {
    return [
      {
        name: `Follow ${roleName} how-to`,
        success_criteria: 'Read and follow the role how-to.md before executing the task.',
      },
    ];
  }

  return stepHeadings.slice(0, 25).map((h, idx) => {
    // First non-empty, non-heading line after this heading = a hint.
    let hint = '';
    for (let j = h.lineIdx + 1; j < lines.length; j++) {
      const l = lines[j].trim();
      if (!l) continue;
      if (/^#{1,6}\s/.test(l)) break;
      hint = l.replace(/^[-*]\s+/, '').slice(0, 200);
      break;
    }
    return {
      name: `${idx + 1}. ${h.text.replace(/^sop\s*\d+(\.\d+)?\s*[:.-]?\s*/i, '').slice(0, 120)}`,
      success_criteria: hint || undefined,
    };
  });
}

function extractDescription(markdown: string): string {
  // First non-empty paragraph that isn't a heading.
  const lines = markdown.split('\n');
  for (const raw of lines) {
    const l = raw.trim();
    if (!l || l.startsWith('#') || l.startsWith('>')) continue;
    return l.replace(/^[-*]\s+/, '').slice(0, 280);
  }
  return '';
}

export interface ParsedRoleSOP {
  slug: string;
  name: string;
  description: string;
  department: string;
  role: string;
  task_keywords: string;
  steps: SOPStep[];
}

/** Stable, collision-proof slug for an imported role SOP. */
export function roleLibrarySlug(department: string, role: string): string {
  return `${ROLE_LIBRARY_SOURCE}:${department}/${role}`;
}

export function parseRoleHowTo(howto: RoleHowTo): ParsedRoleSOP {
  const name = extractTitle(howto.markdown, howto.role);
  const steps = extractStepsFromHowTo(howto.markdown, howto.role);
  const keywords = Array.from(
    new Set(
      [howto.role, howto.department, ...howto.role.split(/[-_]/)]
        .map((k) => k.toLowerCase().trim())
        .filter((k) => k.length >= 3)
    )
  ).join(',');
  return {
    slug: roleLibrarySlug(howto.department, howto.role),
    name,
    description: extractDescription(howto.markdown) || `Role library SOP for ${howto.role} (${howto.department}).`,
    department: howto.department,
    role: howto.role,
    task_keywords: keywords,
    steps,
  };
}

// ---------- upsert ----------

interface ExistingSopRow {
  id: string;
  source: string | null;
  version: number;
  name: string | null;
  description: string | null;
  department: string | null;
  role: string | null;
  task_keywords: string | null;
  steps: string | null;
  deleted_at: string | null;
  department_original: string | null;
  specialty: string | null;
  home_department: string | null;
}

function upsertRoleSOP(parsed: ParsedRoleSOP): ImportedSOPSummary {
  const now = new Date().toISOString();
  const existing = queryOne<ExistingSopRow>(
    'SELECT id, source, version, name, description, department, role, task_keywords, steps, deleted_at, department_original, specialty, home_department FROM sops WHERE slug = ?',
    [parsed.slug]
  );

  if (existing) {
    // Refuse to clobber a user-authored row that happens to share the slug.
    if (existing.source !== ROLE_LIBRARY_SOURCE) {
      return {
        slug: parsed.slug,
        department: parsed.department,
        role: parsed.role,
        name: parsed.name,
        action: 'skipped',
        reason: `slug owned by a non-role-library SOP (source=${existing.source ?? 'null'}); not overwriting`,
      };
    }
    // WS6: `department` (the home) is derived from the on-disk specialty folder
    // by the one helper, so the import can never re-introduce a double spelling.
    // The import key (roleLibrarySlug, `role-library:<dept>/<role>`) keeps the
    // ON-DISK specialty, unchanged: a changed key would strand every task that
    // points at the old procedure.
    const dept = sopDepartmentFields(parsed.department);
    // ponytail: skip-if-unchanged + never shrink steps. Re-import on every
    // roll must not rewrite identical rows, and the heading extractor emits
    // {name,hint} only -- overwriting rich stored steps (checklist etc.)
    // destroys content (Mac final3: 451 rows truncated in one burst).
    // Keep stored steps when parsed steps are a name-subset of them.
    let storedParsed: unknown = null;
    try { storedParsed = JSON.parse(existing.steps ?? ''); } catch { storedParsed = null; }
    const storedJson = storedParsed === null ? existing.steps : JSON.stringify(storedParsed);
    const richerStored = Array.isArray(storedParsed) && storedParsed.length >= parsed.steps.length &&
      storedParsed.some((s: any) => s && (Array.isArray(s.checklist) || s.persona_hint || (typeof s.success_criteria === 'string' && s.success_criteria.length > 200)));
    const stepsJson = richerStored ? (storedJson as string) : JSON.stringify(parsed.steps);
    const unchanged =
      existing.name === parsed.name &&
      existing.description === parsed.description &&
      existing.department === dept.department &&
      existing.role === parsed.role &&
      existing.task_keywords === parsed.task_keywords &&
      storedJson === stepsJson &&
      existing.deleted_at === null &&
      existing.department_original === dept.department_original &&
      existing.specialty === dept.specialty &&
      existing.home_department === dept.home_department;
    if (unchanged) {
      return { slug: parsed.slug, department: parsed.department, role: parsed.role, name: parsed.name, action: 'skipped', reason: 'unchanged' };
    }
    run(
      `UPDATE sops
         SET name = ?, description = ?, department = ?, role = ?, source = ?,
             task_keywords = ?, steps = ?, version = version + 1, updated_at = ?,
             deleted_at = NULL,
             department_original = ?, specialty = ?, home_department = ?
       WHERE id = ?`,
      [
        parsed.name,
        parsed.description,
        dept.department,
        parsed.role,
        ROLE_LIBRARY_SOURCE,
        parsed.task_keywords,
        stepsJson,
        now,
        dept.department_original,
        dept.specialty,
        dept.home_department,
        existing.id,
      ]
    );
    return {
      slug: parsed.slug,
      department: parsed.department,
      role: parsed.role,
      name: parsed.name,
      action: 'updated',
    };
  }

  const insertDept = sopDepartmentFields(parsed.department);
  run(
    `INSERT INTO sops
       (id, name, slug, description, version, department, role, source, task_keywords, steps, created_at, updated_at,
        department_original, specialty, home_department)
     VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      uuidv4(),
      parsed.name,
      parsed.slug,
      parsed.description,
      insertDept.department,
      parsed.role,
      ROLE_LIBRARY_SOURCE,
      parsed.task_keywords,
      JSON.stringify(parsed.steps),
      now,
      now,
      insertDept.department_original,
      insertDept.specialty,
      insertDept.home_department,
    ]
  );
  return {
    slug: parsed.slug,
    department: parsed.department,
    role: parsed.role,
    name: parsed.name,
    action: 'inserted',
  };
}

export interface ImportOptions {
  /** Path to the departments/ tree. Defaults via resolveDepartmentsPath(). */
  departmentsPath?: string | null;
  /**
   * Soft-delete role-library SOPs that are no longer present on disk. ONLY ever
   * touches rows with source='role-library'. Default false (additive-only).
   */
  pruneMissing?: boolean;
}

/**
 * Import (upsert) every role how-to.md under the departments tree into `sops`.
 * Returns a per-row summary. Wrapped in a single transaction so a partial
 * failure rolls back cleanly.
 *
 * Makes NO embedding calls. The role library is "no embeddings by design"
 * (onboarding docs/EMBEDDINGS.md); SOP vectors are built once centrally and
 * shipped as the sop-embeddings release asset. This import runs on every
 * update, so a per-row embed here re-billed the client's own key for the whole
 * role library on every roll.
 */
export function importRoleLibrary(opts: ImportOptions = {}): ImportResult {
  const departmentsPath = resolveDepartmentsPath(opts.departmentsPath);
  const howtos = discoverRoleHowTos(departmentsPath);

  return transaction((): ImportResult => {
    const items: ImportedSOPSummary[] = [];
    const seenSlugs = new Set<string>();

    for (const howto of howtos) {
      const parsed = parseRoleHowTo(howto);
      seenSlugs.add(parsed.slug);
      items.push(upsertRoleSOP(parsed));
    }

    let pruned = 0;
    if (opts.pruneMissing) {
      const existingLib = queryAll<{ id: string; slug: string }>(
        `SELECT id, slug FROM sops WHERE source = ? AND deleted_at IS NULL`,
        [ROLE_LIBRARY_SOURCE]
      );
      const now = new Date().toISOString();
      for (const row of existingLib) {
        if (!seenSlugs.has(row.slug)) {
          run('UPDATE sops SET deleted_at = ? WHERE id = ?', [now, row.id]);
          pruned++;
        }
      }
    }

    return {
      departments_path: departmentsPath,
      scanned_roles: howtos.length,
      inserted: items.filter((i) => i.action === 'inserted').length,
      updated: items.filter((i) => i.action === 'updated').length,
      skipped: items.filter((i) => i.action === 'skipped').length,
      pruned,
      items,
    };
  });
}
