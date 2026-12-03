'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { motion } from 'framer-motion';
import { ChevronLeft, ChevronDown, ChevronRight, Users } from 'lucide-react';
import { DepartmentPerformanceSection } from '@/components/ceo-board/DepartmentPerformanceSection';
import { Breadcrumb } from '@/components/Breadcrumb';
import { DEPARTMENTS, departmentOf, specialtiesOf } from '@/lib/routing/department-groups';
import groupsFile from '@/lib/routing/department-groups.json';

/**
 * UI-07 — ten department view with specialty roll-up.
 *
 * The ten departments are a GROUPING, never an alias: a specialty keeps its
 * own identifier and is simply reachable under exactly one department card
 * (release invariant 10). Identities the client created on their own box
 * resolve to `custom` and are shown under "Your custom teams".
 *
 * The map is CC-01's vendored `department-groups.json` (93 shipped records);
 * this screen only groups and displays it, it never re-declares it.
 */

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
    const canonical = IDENTITY_ALIASES[identity] ?? identity;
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

interface CanonicalDepartmentEntry {
  id: string;
}

interface CanonicalDepartmentsResponse {
  mandatory?: Array<CanonicalDepartmentEntry | string>;
  universal_primary_vertical?: Array<CanonicalDepartmentEntry | string>;
}

function entryId(entry: CanonicalDepartmentEntry | string): string {
  return typeof entry === 'string' ? entry : entry?.id;
}

// Page-level animation variants
const pageVariants = {
  hidden: { opacity: 0 },
  visible: {
    opacity: 1,
    transition: {
      staggerChildren: 0.15,
      delayChildren: 0.1,
    },
  },
};

const sectionVariants = {
  hidden: { opacity: 0, y: 30 },
  visible: {
    opacity: 1,
    y: 0,
    transition: {
      duration: 0.6,
      ease: [0.4, 0, 0.2, 1] as [number, number, number, number],
    },
  },
};

export default function DepartmentBreakdownsPage() {
  const router = useRouter();
  const [activeIdentities, setActiveIdentities] = useState<string[]>(() => standardSpecialties());
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    async function loadDepartments() {
      try {
        const res = await fetch('/api/interview/canonical-departments');
        if (!res.ok) return;
        const data = (await res.json()) as CanonicalDepartmentsResponse;
        const ids = [
          ...(data.mandatory ?? []),
          ...(data.universal_primary_vertical ?? []),
        ]
          .map(entryId)
          .filter((id): id is string => typeof id === 'string' && id.length > 0);
        if (!cancelled && ids.length > 0) setActiveIdentities(ids);
      } catch {
        // The standard floor list stays in place; the view is never empty.
      }
    }
    loadDepartments();
    return () => {
      cancelled = true;
    };
  }, []);

  const rollUp = useMemo(() => rollUpDepartments(activeIdentities), [activeIdentities]);

  return (
    <motion.div
      className="min-h-screen bg-[#F8F9FB]"
      variants={pageVariants}
      initial="hidden"
      animate="visible"
    >
      {/* Header */}
      <motion.header
        variants={sectionVariants}
        className="sticky top-0 z-50 bg-white/80 backdrop-blur-md border-b border-gray-200 px-4 sm:px-6 lg:px-8"
      >
        <div className="h-16 flex items-center justify-between">
          {/* Left - Back Button & Breadcrumb/Title */}
          <div className="flex items-center gap-4">
            <button
              onClick={() => router.push('/ceo-board')}
              className="flex items-center gap-2 px-4 py-2 bg-white border border-gray-200 rounded-lg text-gray-700 hover:bg-gray-50 text-sm font-medium"
            >
              <ChevronLeft className="h-4 w-4" />
              Back to CEO Board
            </button>
            <div>
              <Breadcrumb
                items={[
                  { label: 'Home', href: '/' },
                  { label: 'CEO Board', href: '/ceo-board' },
                  { label: 'Departments' },
                ]}
              />
              <h1 className="text-page-title text-gray-900 mt-1">Departments</h1>
            </div>
          </div>

          {/* Right - Subtitle */}
          <div className="hidden sm:block">
            <p className="text-base text-gray-500">Performance overview by department</p>
          </div>
        </div>
      </motion.header>

      {/* Main Content */}
      <main className="p-4 sm:p-6 lg:p-8">
        <div className="max-w-[1600px] mx-auto space-y-8">
          {/* Ten departments, specialties rolled up underneath */}
          <motion.section variants={sectionVariants}>
            <div className="flex items-center gap-3 mb-4">
              <div className="w-1.5 h-8 rounded-full bg-indigo-500 flex-shrink-0" />
              <div>
                <h2 className="text-xl font-bold text-gray-900 tracking-tight">
                  Ten Departments
                </h2>
                <p className="text-sm text-gray-500">
                  Every active specialty sits under exactly one department
                </p>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {rollUp.departments.map((department) => {
                const isOpen = expanded === department.id;
                const shown =
                  department.active.length > 0 ? department.active : department.specialties;
                return (
                  <div
                    key={department.id}
                    className="rounded-2xl bg-white shadow-sm border border-gray-100"
                  >
                    <button
                      type="button"
                      onClick={() => setExpanded(isOpen ? null : department.id)}
                      aria-expanded={isOpen}
                      className="w-full flex items-center justify-between gap-3 p-4 text-left hover:bg-gray-50 rounded-2xl"
                    >
                      <span className="min-w-0">
                        <span className="block text-sm font-semibold text-gray-900 truncate">
                          {department.label}
                        </span>
                        <span className="block text-xs text-gray-500 mt-0.5">
                          {shown.length} {shown.length === 1 ? 'specialty' : 'specialties'}
                          {department.active.length > 0
                            ? ` active of ${department.specialties.length} standard`
                            : ' standard'}
                        </span>
                      </span>
                      {isOpen ? (
                        <ChevronDown className="h-4 w-4 text-gray-400 flex-shrink-0" />
                      ) : (
                        <ChevronRight className="h-4 w-4 text-gray-400 flex-shrink-0" />
                      )}
                    </button>

                    {isOpen && (
                      <div className="px-4 pb-4 flex flex-wrap gap-1.5">
                        {shown.map((identity) => (
                          <span
                            key={identity}
                            className={`text-xs px-2 py-1 rounded-full ${
                              department.active.includes(identity)
                                ? 'bg-indigo-50 text-indigo-700 font-medium'
                                : 'bg-gray-100 text-gray-600'
                            }`}
                          >
                            {identity}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>

            {rollUp.custom.length > 0 && (
              <div className="mt-4 rounded-2xl bg-white shadow-sm border border-dashed border-gray-300 p-4">
                <div className="flex items-center gap-2 mb-2">
                  <Users className="h-4 w-4 text-gray-500" />
                  <h3 className="text-sm font-semibold text-gray-900">Your custom teams</h3>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {rollUp.custom.map((identity) => (
                    <span
                      key={identity}
                      className="text-xs px-2 py-1 rounded-full bg-gray-100 text-gray-600"
                    >
                      {identity}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </motion.section>

          <motion.section variants={sectionVariants}>
            <DepartmentPerformanceSection />
          </motion.section>

          {/* Footer Spacer */}
          <motion.div variants={sectionVariants} className="h-8" />
        </div>
      </main>
    </motion.div>
  );
}
