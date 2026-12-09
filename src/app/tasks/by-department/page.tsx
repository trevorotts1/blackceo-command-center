'use client';

/**
 * /tasks/by-department - Department picker.
 *
 * PRD 3.8: replaces the old /workspace route. Renders a grid of
 * department cards. Clicking a card opens that department's focused
 * Kanban (with department-only KPIs and no sidebar of other departments).
 * Back button returns to the picker.
 *
 * Focused department pages still live at /workspace/[slug]; that route
 * is untouched in this release (the slug-specific view is owned by a
 * different track). This page links there for now; if/when the slug route
 * is renamed it can be swapped in one place below.
 */

import { useEffect, useState, Suspense, useCallback } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import { motion } from 'framer-motion';
import { Building2, Users, BarChart3, ArrowRight, Activity, Loader2, Home, GripVertical, ListTodo } from 'lucide-react';
import { useCompanyBrand } from '@/hooks/useCompanyBrand';
import { HealthIndicator } from '@/components/HealthIndicator';
import { Breadcrumb } from '@/components/Breadcrumb';
import { DragDropContext, Droppable, Draggable, DropResult } from '@hello-pangea/dnd';
import {
  groupWorkspacesByHeading,
  groupWorkspacesByDepartment,
  headingHead,
  rosterAgentCount,
  type Workspace,
} from './_lib';

const gradients = [
  'from-indigo-500 to-purple-600',
  'from-emerald-500 to-teal-600',
  'from-rose-500 to-pink-600',
  'from-amber-500 to-orange-600',
  'from-sky-500 to-blue-600',
  'from-violet-500 to-fuchsia-600',
  'from-lime-500 to-green-600',
  'from-red-500 to-rose-600',
];

function DepartmentPickerInner() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const brand = useCompanyBrand();
  const companyFilter = searchParams.get('company');
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [rosterCount, setRosterCount] = useState<number | null>(null);
  const [companyName, setCompanyName] = useState('');
  const [companyLoaded, setCompanyLoaded] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    async function fetchData() {
      try {
        const [wsRes, companyRes] = await Promise.all([
          fetch('/api/workspaces?stats=true', { cache: 'no-store' }),
          fetch('/api/company', { cache: 'no-store' }),
        ]);
        const wsData = await wsRes.json();
        const companyData = await companyRes.json();

        let allWorkspaces: Workspace[] = Array.isArray(wsData) ? wsData : wsData.workspaces || [];

        allWorkspaces = allWorkspaces.filter((w) => {
          const slug = (w as any).slug || w.id;
          if (!w.name || w.name.trim() === '') return false;
          return !slug.startsWith('acme-') &&
                 !slug.startsWith('zhw-') &&
                 slug !== 'default';
        });

        if (companyFilter) {
          allWorkspaces = allWorkspaces.filter(
            (w) => (w as any).company_id === companyFilter
          );
        }

        // Hoist the CEO department to the top of the drag-reorder picker so it
        // is pinned #1 here too. A drag that demotes it is cosmetic only — DB
        // migration 046 (sort_order = 0) plus this hoist keep CEO first on the
        // next load.
        const ceoIdx = allWorkspaces.findIndex((w) => {
          const slug = ((w as any).slug || w.id || '').toLowerCase();
          return slug === 'ceo' || slug === 'dept-ceo' || (w.name || '').toLowerCase() === 'ceo';
        });
        if (ceoIdx > 0) allWorkspaces.unshift(allWorkspaces.splice(ceoIdx, 1)[0]);

        setWorkspaces(allWorkspaces);
        const name = companyData?.name || companyData?.company?.name || '';
        setCompanyName(name);
        // WS5: the roster's own agent count (never the specialty count).
        try {
          const [deptRes, agentsRes] = await Promise.all([
            fetch('/api/departments', { cache: 'no-store' }),
            fetch('/api/agents', { cache: 'no-store' }),
          ]);
          const deptBody = deptRes.ok ? await deptRes.json() : null;
          const agentsBody = agentsRes.ok ? await agentsRes.json() : null;
          setRosterCount(rosterAgentCount(deptBody, agentsBody));
        } catch {
          // Non-fatal: no count is better than a wrong one.
        }
      } catch (err) {
        console.error('Failed to fetch workspaces:', err);
      } finally {
        setLoading(false);
        setCompanyLoaded(true);
      }
    }
    fetchData();
  }, [companyFilter]);

  const onDragEnd = useCallback(async (result: DropResult) => {
    if (!result.destination) return;
    if (result.source.droppableId !== result.destination.droppableId) return;
    const group = groupWorkspacesByDepartment(workspaces).find(
      (candidate) => `dept-${candidate.id}` === result.source.droppableId
    );
    if (!group) return;
    const from = result.source.index;
    const to = result.destination.index;
    if (from === to) return;

    const reorderedGroup = Array.from(group.workspaces);
    const [moved] = reorderedGroup.splice(from, 1);
    reorderedGroup.splice(to, 0, moved);

    // Reorder only this department's slots; every other group keeps position.
    const inGroup = new Set(group.workspaces.map((w) => w.id));
    let cursor = 0;
    const reordered = workspaces.map((w) => (inGroup.has(w.id) ? reorderedGroup[cursor++] : w));
    setWorkspaces(reordered);

    setSaving(true);
    try {
      const order = reordered.map((w) => w.id);
      await fetch('/api/workspaces', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ order }),
      });
    } catch (err) {
      console.error('Failed to persist workspace order:', err);
    } finally {
      setSaving(false);
    }
  }, [workspaces]);

  if (loading) {
    return (
      <div className="min-h-screen bg-bcc-bg flex items-center justify-center">
        <div className="flex flex-col items-center gap-3 text-gray-500">
          <Loader2 className="h-8 w-8 animate-spin" />
          <span className="text-sm font-medium">Loading departments...</span>
        </div>
      </div>
    );
  }

  const hasBrand = brand.primaryColor && brand.secondaryColor;
  const cardBackground = hasBrand
    ? { background: `linear-gradient(135deg, ${brand.primaryLight}, ${brand.secondaryLight})` }
    : null;
  // WS5: the twelve headings (ten, General, Your custom teams), always all of them.
  const byHeading = groupWorkspacesByHeading(workspaces);

  return (
    <div className="min-h-screen bg-bcc-bg flex flex-col">
      <header className="h-16 bg-white border-b border-gray-200 px-6 flex items-center justify-between">
        <div className="flex items-center gap-4">
          <div className="flex items-center gap-2">
            <div className="w-9 h-9 bg-gradient-to-br from-indigo-500 to-purple-600 rounded-lg flex items-center justify-center">
              <Building2 className="w-5 h-5 text-white" />
            </div>
            {companyLoaded ? (
              companyName ? (
                <span className="text-gray-900 font-bold text-xl tracking-tight">{companyName}</span>
              ) : null
            ) : (
              <span
                aria-hidden="true"
                className="inline-block h-5 w-32 rounded bg-gray-200 animate-pulse"
              />
            )}
          </div>
          <div className="h-6 w-px bg-gray-200 mx-2" />
          <h1 className="text-gray-900 font-semibold text-lg">Departments</h1>
          {saving && (
            <span className="text-xs text-indigo-500 font-medium animate-pulse ml-2">Saving order...</span>
          )}
        </div>

        <div className="flex items-center gap-3">
          <motion.button
            onClick={() => router.push('/')}
            className="flex items-center gap-2 px-4 py-2 bg-white border border-gray-200 text-gray-700 rounded-xl font-medium text-sm hover:bg-gray-50 transition-all"
            whileHover={{ scale: 1.02 }}
            whileTap={{ scale: 0.98 }}
          >
            <Home className="w-4 h-4" />
            Home
          </motion.button>
          <motion.button
            onClick={() => router.push('/ceo-board')}
            className="flex items-center gap-2 px-4 py-2 bg-gradient-to-r from-indigo-600 to-purple-600 text-white rounded-xl font-medium text-sm shadow-sm hover:shadow-md transition-all"
            whileHover={{ scale: 1.02 }}
            whileTap={{ scale: 0.98 }}
          >
            <BarChart3 className="w-4 h-4" />
            Performance Board
          </motion.button>
        </div>
      </header>

      <main className="flex-1 flex flex-col items-center px-6 py-12">
        <motion.div
          className="max-w-6xl w-full"
          initial={{ opacity: 0, y: 20 }}
          animate={{ opacity: 1, y: 0 }}
        >
          <div className="text-center mb-12">
            <div className="max-w-6xl mx-auto px-6 mb-4 text-left">
              <Breadcrumb
                items={[
                  { label: 'Home', href: '/' },
                  { label: 'Departments' },
                ]}
              />
            </div>
            <h2 className="text-4xl sm:text-5xl font-bold text-gray-900 mb-4">
              Pick a Department
            </h2>
            <p className="text-gray-500 text-lg max-w-xl mx-auto">
              Focus mode, one department at a time. Drag to reorder. Use the back button to return here.
            </p>
          </div>

          {workspaces.length === 0 ? (
            <div className="text-center py-20">
              <p className="text-gray-500 text-lg">No departments found.</p>
              <p className="text-gray-400 text-sm mt-2">Create your first department to get started.</p>
            </div>
          ) : (
            <div className="space-y-10">
              {byHeading.groups.map((group) => (
                <section key={group.id} aria-label={group.label} data-testid={`heading-${group.id}`}>
                  <div className="flex items-baseline gap-3 mb-1">
                    <h3 className="text-xl font-bold text-gray-900">{group.label}</h3>
                    <span className="text-xs font-medium uppercase tracking-wider text-gray-400">
                      {group.workspaces.length} {group.workspaces.length === 1 ? 'team' : 'teams'}
                    </span>
                  </div>
                  <div
                    data-testid={`heading-head-${group.id}`}
                    className="mb-4 text-sm text-gray-500"
                  >
                    {headingHead(group.id, group.label, group.workspaces)}
                  </div>
                  {group.workspaces.length === 0 && group.id === 'custom' && byHeading.emptyGroupIds.length > 0 && (
                    <div className="mb-4 text-xs text-gray-400" data-testid="empty-group-report">
                      {byHeading.emptyGroupIds.length} team
                      {byHeading.emptyGroupIds.length === 1 ? '' : 's'} with no department group are listed
                      under Your custom teams.
                    </div>
                  )}
                  <DragDropContext onDragEnd={onDragEnd}>
                    <Droppable droppableId={`dept-${group.id}`}>
                      {(provided) => (
                        <div
                          ref={provided.innerRef}
                          {...provided.droppableProps}
                          className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6"
                        >
                          {group.workspaces.map((workspace, index) => (
                      <Draggable
                        key={workspace.id}
                        draggableId={workspace.id}
                        index={index}
                      >
                        {(dragProvided, snapshot) => (
                          <div
                            ref={dragProvided.innerRef}
                            {...dragProvided.draggableProps}
                            style={{
                              ...dragProvided.draggableProps.style,
                            }}
                          >
                            <motion.button
                              onClick={() => router.push(`/workspace/${workspace.slug || workspace.id}`)}
                              className={`group relative w-full text-left ${snapshot.isDragging ? 'z-50' : ''}`}
                              initial={{ opacity: 0, y: 20 }}
                              animate={{ opacity: 1, y: 0 }}
                              transition={{ delay: index * 0.05 }}
                              whileHover={{ scale: snapshot.isDragging ? 1.0 : 1.03 }}
                              whileTap={{ scale: 0.98 }}
                            >
                              <div
                                className={`relative overflow-hidden rounded-3xl ${cardBackground ? '' : `bg-gradient-to-br ${gradients[index % gradients.length]}`} p-6 sm:p-8 min-h-[180px] flex flex-col shadow-xl shadow-gray-200/50 group-hover:shadow-2xl group-hover:shadow-gray-300/50 transition-shadow duration-300 ${snapshot.isDragging ? 'ring-2 ring-indigo-400 shadow-2xl shadow-indigo-200/50' : ''}`}
                                style={cardBackground || undefined}
                              >
                                <div
                                  {...dragProvided.dragHandleProps}
                                  className="absolute top-3 right-3 z-20 p-1.5 rounded-lg bg-white/20 backdrop-blur-sm opacity-0 group-hover:opacity-100 transition-opacity cursor-grab active:cursor-grabbing"
                                  title="Drag to reorder"
                                >
                                  <GripVertical className="w-4 h-4 text-white/80" />
                                </div>

                                <div className="absolute -top-10 -right-10 w-40 h-40 bg-white/10 rounded-full blur-2xl" />
                                <div className="absolute -bottom-10 -left-10 w-32 h-32 bg-black/5 rounded-full blur-xl" />

                                <div className="relative z-10 flex flex-col h-full">
                                  <div className="flex items-center justify-between mb-4">
                                    <div className="flex items-center gap-2 px-3 py-1.5 bg-white/20 backdrop-blur-sm rounded-full">
                                      <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
                                      <span className="text-white text-xs font-medium uppercase tracking-wider">Active</span>
                                    </div>
                                    <Users className="w-6 h-6 text-white" />
                                  </div>

                                  <h3 className="text-white font-bold text-2xl mb-2 leading-tight">
                                    {workspace.icon ? `${workspace.icon} ` : ''}{workspace.name}
                                  </h3>

                                  {workspace.description && (
                                    <p className="text-white text-sm line-clamp-2 mt-auto">
                                      {workspace.description}
                                    </p>
                                  )}

                                  {(workspace.taskCounts || workspace.agentCount !== undefined) && (
                                    <div className="flex items-center gap-4 mt-2 text-white text-sm">
                                      {workspace.taskCounts && (
                                        <span className="flex items-center gap-1"><ListTodo className="w-3.5 h-3.5" /> {workspace.taskCounts.total} tasks</span>
                                      )}
                                      {workspace.agentCount !== undefined && (
                                        <span className="flex items-center gap-1"><Users className="w-3.5 h-3.5" /> {workspace.agentCount} agents</span>
                                      )}
                                    </div>
                                  )}

                                  <div className="mt-4 flex items-center gap-2 text-white font-medium">
                                    <span className="text-sm">Open Department</span>
                                    <ArrowRight className="w-4 h-4 group-hover:translate-x-1 transition-transform duration-200" />
                                  </div>
                                </div>
                              </div>
                            </motion.button>
                          </div>
                        )}
                      </Draggable>
                          ))}
                          {provided.placeholder}
                        </div>
                      )}
                    </Droppable>
                  </DragDropContext>
                </section>
              ))}
            </div>
          )}

          <div className="mt-12 text-center">
            <div className="inline-flex items-center gap-2 px-4 py-2 bg-white border border-gray-200 rounded-full text-gray-500 text-sm">
              <Activity className="w-4 h-4 text-indigo-500" />
              <span>{workspaces.length} teams</span>
              {rosterCount !== null && (
                <>
                  <span className="w-1 h-1 bg-gray-300 rounded-full" />
                  <span data-testid="dept-roster-count">{rosterCount} agents in the roster</span>
                </>
              )}
              <span className="w-1 h-1 bg-gray-300 rounded-full" />
              <HealthIndicator viewerRole="client" />
            </div>
          </div>
        </motion.div>
      </main>
    </div>
  );
}

export default function DepartmentPickerPage() {
  return (
    <Suspense fallback={
      <div className="min-h-screen bg-bcc-bg flex items-center justify-center">
        <Loader2 className="h-8 w-8 animate-spin text-gray-400" />
      </div>
    }>
      <DepartmentPickerInner />
    </Suspense>
  );
}
