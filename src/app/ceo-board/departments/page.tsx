'use client';

import { useEffect, useMemo, useState } from 'react';
import { useRouter } from 'next/navigation';
import { motion } from 'framer-motion';
import { ChevronLeft, ChevronDown, ChevronRight } from 'lucide-react';
import { DepartmentPerformanceSection } from '@/components/ceo-board/DepartmentPerformanceSection';
import { Breadcrumb } from '@/components/Breadcrumb';
import {
  standardSpecialties,
  departmentHeadings,
  headsByGroup,
  rosterAgentCount,
} from './_lib';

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
  const [heads, setHeads] = useState<Record<string, string | null>>({});
  const [rosterCount, setRosterCount] = useState<number | null>(null);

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
      // WS5: head names and the roster's own agent count.
      try {
        const [deptRes, agentsRes] = await Promise.all([
          fetch('/api/departments', { cache: 'no-store' }),
          fetch('/api/agents', { cache: 'no-store' }),
        ]);
        if (cancelled) return;
        const deptBody = deptRes.ok ? await deptRes.json() : null;
        const agentsBody = agentsRes.ok ? await agentsRes.json() : null;
        setHeads(headsByGroup(deptBody));
        setRosterCount(rosterAgentCount(deptBody, agentsBody));
      } catch {
        // Non-fatal: heads fall back to "Head Of <label>", no count is shown.
      }
    }
    loadDepartments();
    return () => {
      cancelled = true;
    };
  }, []);

  const headings = useMemo(
    () => departmentHeadings(activeIdentities, heads),
    [activeIdentities, heads],
  );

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
          {/* WS5 — the TWELVE top-level headings: ten departments, General,
              Your custom teams. Every specialty sits under exactly one; none is
              a top-level card. The head line names the department's head. */}
          <motion.section variants={sectionVariants}>
            <div className="flex items-center gap-3 mb-4">
              <div className="w-1.5 h-8 rounded-full bg-indigo-500 flex-shrink-0" />
              <div>
                <h2 className="text-xl font-bold text-gray-900 tracking-tight">
                  Departments
                </h2>
                <p className="text-sm text-gray-500">
                  {rosterCount !== null
                    ? `${rosterCount} agents in the roster, led by ${headings.length} departments`
                    : 'Every active specialty sits under exactly one department'}
                </p>
              </div>
              {rosterCount !== null && (
                <span
                  data-testid="dept-roster-count"
                  className="ml-auto bg-gray-100 text-gray-600 text-xs px-2 py-0.5 rounded-full font-medium"
                >
                  {rosterCount} agents
                </span>
              )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {headings.map((heading) => {
                const isOpen = expanded === heading.id;
                const isCustom = heading.id === 'custom';
                const shown = heading.active.length > 0 ? heading.active : heading.specialties;
                return (
                  <div
                    key={heading.id}
                    data-testid={`heading-${heading.id}`}
                    className={`rounded-2xl bg-white shadow-sm border ${
                      isCustom ? 'border-dashed border-gray-300' : 'border-gray-100'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setExpanded(isOpen ? null : heading.id)}
                      aria-expanded={isOpen}
                      className="w-full flex items-center justify-between gap-3 p-4 text-left hover:bg-gray-50 rounded-2xl"
                    >
                      <span className="min-w-0">
                        <span className="block text-sm font-semibold text-gray-900 truncate">
                          {heading.label}
                        </span>
                        {heading.head && (
                          <span
                            data-testid={`heading-head-${heading.id}`}
                            className="block text-xs text-gray-500 mt-0.5 truncate"
                          >
                            {heading.head}
                          </span>
                        )}
                        <span className="block text-xs text-gray-400 mt-0.5">
                          {isCustom
                            ? `${shown.length} ${shown.length === 1 ? 'team' : 'teams'}`
                            : `${shown.length} ${shown.length === 1 ? 'specialty' : 'specialties'}`}
                          {!isCustom && heading.active.length > 0
                            ? ` active of ${heading.specialties.length} standard`
                            : ''}
                        </span>
                      </span>
                      {isOpen ? (
                        <ChevronDown className="h-4 w-4 text-gray-400 flex-shrink-0" />
                      ) : (
                        <ChevronRight className="h-4 w-4 text-gray-400 flex-shrink-0" />
                      )}
                    </button>

                    {isOpen && shown.length > 0 && (
                      <div className="px-4 pb-4 flex flex-wrap gap-1.5">
                        {shown.map((identity) => (
                          <span
                            key={identity}
                            className={`text-xs px-2 py-1 rounded-full ${
                              heading.active.includes(identity)
                                ? 'bg-indigo-50 text-indigo-700 font-medium'
                                : 'bg-gray-100 text-gray-600'
                            }`}
                          >
                            {identity}
                          </span>
                        ))}
                      </div>
                    )}
                    {isOpen && isCustom && shown.length === 0 && (
                      <div className="px-4 pb-4 text-xs text-gray-400">
                        No client-created teams yet.
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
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
