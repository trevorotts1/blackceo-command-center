'use client';

/**
 * Pipeline overview (design Section 7, F07, F49): page header with a
 * mount-gated "Updated" caption, the F07 data status bar and survey intake
 * banner, the pinned Needs attention list and KPI tiles, server-side search
 * and filters, and the episode pipeline as a stage-grouped list (default)
 * with a display-only board toggle on desktop.
 *
 * F07 honest outage states: the last good summary and job list stay on
 * screen through a failed load or a dataAvailable false response, including
 * the silent background refresh. That view lives in component state only and
 * is cleared whenever the viewer session changes. Polling per Section 7.4:
 * every 15 seconds while the tab is visible, no websockets, no sounds, no
 * client toasts (move in silence). Desktop row clicks open the right-side
 * drawer; mobile navigates to the episode page.
 *
 * F49: search, filter counts and tile counts come from the server over every
 * record the viewer may see, not only the loaded page. A poll refresh keeps
 * the filters, the scroll position and the already loaded pages.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { LayoutGrid, List, RefreshCw, Search, X } from 'lucide-react';
import KpiRow, { type KpiCounts, type KpiTileKey } from './KpiRow';
import NeedsAttention, {
  type CaseGroupView,
  type NeedsAttentionFilter,
  type PodcastCaseView,
} from './NeedsAttention';
import EpisodeRow, { type AnyJob } from './EpisodeRow';
import StagePill from './StagePill';
import { EpisodeDrawer } from './EpisodeDetail';
import { EmptyState, LoadingState } from './states';
import { DataStatusBar } from './DataStatusBar';
import { IntakeStatusBanner, type IntakeStatus } from './IntakeStatusBanner';
import type { PodcastStatus, PodcastSummary } from '@/lib/podcast/types';
import {
  MODE_LABELS,
  PIPELINE_ORDER,
  STYLE_LABELS,
  stageMetaFor,
} from '@/lib/podcast/stages';
import { relativeTime } from '@/lib/podcast/format';

const POLL_MS = 15000;
const PAGE_LIMIT = 100;

/** Board column gradient headers: the .column-pill-* 135deg convention applied to the stage hue bases of Section 7.2. */
const COLUMN_GRADIENTS: Record<string, string> = {
  received: 'linear-gradient(135deg, #3B82F6, #2563EB)',
  researching: 'linear-gradient(135deg, #6366F1, #4F46E5)',
  writing: 'linear-gradient(135deg, #10B981, #059669)',
  in_qc: 'linear-gradient(135deg, #F59E0B, #D97706)',
  generating_art: 'linear-gradient(135deg, #8B5CF6, #7C3AED)',
  producing_audio: 'linear-gradient(135deg, #06B6D4, #0891B2)',
  publishing: 'linear-gradient(135deg, var(--brand-500, #4CAF50), var(--brand-700, #388E3C))',
  enrolling: 'linear-gradient(135deg, #0D9488, #0F766E)',
  complete: 'linear-gradient(135deg, #059669, #047857)',
};

interface JobsResponse {
  jobs: AnyJob[];
  nextCursor: string | null;
  lastUpdatedAt: string | null;
  dataAvailable?: boolean;
}

interface SearchCountsResponse {
  total?: number;
  matching?: number;
  byStatus?: Record<string, number>;
  needsAttention?: number | null;
  waitingOnGuests?: number | null;
  inProduction?: number | null;
  live?: number | null;
  deliveryOutstanding?: number | null;
}

interface SearchGuest {
  jobId: string;
  speakerIndex?: number;
  displayName?: string | null;
  showName?: string | null;
  episodeTitle?: string | null;
}

interface SearchResponse {
  dataAvailable?: boolean;
  jobs?: AnyJob[];
  guests?: SearchGuest[];
  guestsAvailable?: boolean;
  nextCursor?: string | null;
  lastUpdatedAt?: string | null;
  counts?: SearchCountsResponse | null;
  boardSyncing?: boolean;
}

interface CasesResponse {
  dataAvailable?: boolean;
  viewerName?: string | null;
  viewerKind?: 'operator' | 'client' | null;
  groups?: CaseGroupView[] | null;
  cases?: PodcastCaseView[] | null;
  boardSyncing?: boolean;
}

interface SummaryResponse extends PodcastSummary {
  dataAvailable?: boolean;
  intakeStatus?: IntakeStatus | null;
  boardSyncing?: boolean;
}

interface CasesState {
  dataAvailable: boolean;
  viewerName: string | null;
  groups: CaseGroupView[];
  cases: PodcastCaseView[];
}

type ListStatusFilter = 'all' | 'in_production' | 'live';

interface ActiveFilters {
  mode: string;
  style: string;
  q: string;
}

const ACTIVE_ORDER: PodcastStatus[] = PIPELINE_ORDER.filter((s) => s !== 'complete');

function hasActiveFilters(filters: ActiveFilters): boolean {
  return filters.q.length > 0 || filters.mode !== 'all' || filters.style !== 'all';
}

function buildSearchUrl(filters: ActiveFilters, limit: number, cursor: string | null): string {
  const params = new URLSearchParams();
  params.set('limit', String(limit));
  if (filters.q) params.set('q', filters.q);
  if (filters.mode !== 'all') params.set('mode', filters.mode);
  if (filters.style !== 'all') params.set('style', filters.style);
  if (cursor) params.set('cursor', cursor);
  return `/api/podcast/search?${params.toString()}`;
}

function toKpiCounts(counts: SearchCountsResponse | null | undefined): KpiCounts | null {
  if (!counts) return null;
  const num = (value: number | null | undefined): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;
  return {
    needsAttention: num(counts.needsAttention),
    waitingOnGuests: num(counts.waitingOnGuests),
    inProduction: num(counts.inProduction),
    live: num(counts.live),
    deliveryOutstanding: num(counts.deliveryOutstanding),
  };
}

function mergeJobs(first: AnyJob[], extra: AnyJob[]): AnyJob[] {
  const seen = new Set<string>();
  const out: AnyJob[] = [];
  for (const job of [...first, ...extra]) {
    if (seen.has(job.jobId)) continue;
    seen.add(job.jobId);
    out.push(job);
  }
  return out;
}

function scrollToId(id: string): void {
  if (typeof document === 'undefined') return;
  const run = () => document.getElementById(id)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
    window.requestAnimationFrame(run);
  } else {
    run();
  }
}

export default function PodcastOverview({ operator }: { operator: boolean }) {
  const router = useRouter();
  const [summary, setSummary] = useState<PodcastSummary | null>(null);
  const [jobs, setJobs] = useState<AnyJob[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [lastUpdated, setLastUpdated] = useState<string | null>(null);
  const [intakeStatus, setIntakeStatus] = useState<IntakeStatus | null | undefined>(undefined);
  const [counts, setCounts] = useState<KpiCounts | null>(null);
  const [casesData, setCasesData] = useState<CasesState | null>(null);
  const [guests, setGuests] = useState<SearchGuest[]>([]);
  const [guestsAvailable, setGuestsAvailable] = useState(false);
  const [boardSyncing, setBoardSyncing] = useState(false);
  const [dashboardRefreshedAt, setDashboardRefreshedAt] = useState<string | null>(null);
  const [lastGoodAt, setLastGoodAt] = useState<string | null>(null);
  const [outage, setOutage] = useState(false);
  const [board, setBoard] = useState(false);
  const [modeFilter, setModeFilter] = useState<string>('all');
  const [styleFilter, setStyleFilter] = useState<string>('all');
  const [query, setQuery] = useState('');
  const [debouncedQuery, setDebouncedQuery] = useState('');
  const [drawerJobId, setDrawerJobId] = useState<string | null>(null);
  const [listStatus, setListStatus] = useState<ListStatusFilter>('all');
  const [caseFilter, setCaseFilter] = useState<NeedsAttentionFilter>('all');
  const [affectedJobIds, setAffectedJobIds] = useState<string[] | null>(null);
  const [mounted, setMounted] = useState(false);
  const loadingMore = useRef(false);
  const epochRef = useRef(0);
  const loadedExtraRef = useRef<AnyJob[]>([]);
  const filtersRef = useRef<ActiveFilters>({ mode: 'all', style: 'all', q: '' });

  useEffect(() => setMounted(true), []);

  // Debounce typed search so server search runs after the viewer stops typing.
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedQuery(query.trim()), 250);
    return () => clearTimeout(timer);
  }, [query]);

  // The last good view lives in component state only, never in browser
  // storage. A viewer session change (operator flag swap or a 401 below)
  // clears it so one viewer's records can never show for another.
  const clearView = useCallback(() => {
    epochRef.current += 1;
    loadedExtraRef.current = [];
    setSummary(null);
    setJobs(null);
    setNextCursor(null);
    setLastUpdated(null);
    setIntakeStatus(undefined);
    setCounts(null);
    setCasesData(null);
    setGuests([]);
    setGuestsAvailable(false);
    setBoardSyncing(false);
    setDashboardRefreshedAt(null);
    setLastGoodAt(null);
    setOutage(false);
    setDrawerJobId(null);
    setListStatus('all');
    setCaseFilter('all');
    setAffectedJobIds(null);
  }, []);

  const load = useCallback(async () => {
    const epoch = epochRef.current;
    const filters = filtersRef.current;
    const active = hasActiveFilters(filters);
    try {
      const summaryReq = fetch('/api/podcast/summary', { cache: 'no-store' });
      const jobsReq = active
        ? null
        : fetch(`/api/podcast/jobs?limit=${PAGE_LIMIT}`, { cache: 'no-store' });
      const searchReq = fetch(buildSearchUrl(filters, active ? PAGE_LIMIT : 1, null), {
        cache: 'no-store',
      });
      const casesReq = fetch('/api/podcast/cases', { cache: 'no-store' });
      const [summaryRes, jobsRes, searchRes, casesRes] = await Promise.all([
        summaryReq,
        jobsReq,
        searchReq,
        casesReq,
      ]);
      if (epoch !== epochRef.current) return;
      if (
        summaryRes.status === 401 ||
        (jobsRes !== null && jobsRes.status === 401) ||
        searchRes.status === 401 ||
        casesRes.status === 401
      ) {
        // Session ended or changed: drop the last good view and let the
        // server render the token gate again.
        clearView();
        router.refresh();
        return;
      }
      if (!summaryRes.ok || (jobsRes !== null && !jobsRes.ok) || !searchRes.ok || !casesRes.ok) {
        throw new Error('bad status');
      }
      const summaryJson = (await summaryRes.json()) as SummaryResponse;
      const jobsJson = jobsRes ? ((await jobsRes.json()) as JobsResponse) : null;
      const searchJson = (await searchRes.json()) as SearchResponse;
      const casesJson = (await casesRes.json()) as CasesResponse;
      if (epoch !== epochRef.current) return;
      const firstJobs = active ? searchJson.jobs : jobsJson?.jobs;
      if (!Array.isArray(firstJobs)) throw new Error('bad jobs');
      const refreshedAt = new Date().toISOString();
      setDashboardRefreshedAt(refreshedAt);
      setIntakeStatus(summaryJson.intakeStatus ?? null);
      const dataAvailable =
        summaryJson.dataAvailable !== false &&
        searchJson.dataAvailable !== false &&
        (jobsJson ? jobsJson.dataAvailable !== false : true);
      if (!dataAvailable) {
        // The server could not read its data: keep the last good view on
        // screen and say so. Never replace it with zeros or an empty list.
        setOutage(true);
        return;
      }
      // A poll refresh replaces only the first page and keeps every page the
      // viewer already loaded, so loaded pages, filters and scroll stay put.
      const merged = mergeJobs(firstJobs as AnyJob[], loadedExtraRef.current);
      setSummary(summaryJson);
      setJobs(merged);
      if (loadedExtraRef.current.length === 0) {
        setNextCursor((active ? searchJson.nextCursor : jobsJson?.nextCursor) ?? null);
      }
      setLastUpdated(
        (active ? searchJson.lastUpdatedAt : jobsJson?.lastUpdatedAt) ??
          searchJson.lastUpdatedAt ??
          null
      );
      setCounts(toKpiCounts(searchJson.counts));
      setGuests(Array.isArray(searchJson.guests) ? searchJson.guests : []);
      setGuestsAvailable(searchJson.guestsAvailable === true);
      setBoardSyncing(
        searchJson.boardSyncing === true ||
          casesJson.boardSyncing === true ||
          summaryJson.boardSyncing === true
      );
      setCasesData({
        dataAvailable: casesJson.dataAvailable !== false,
        viewerName: casesJson.viewerName ?? null,
        groups: Array.isArray(casesJson.groups) ? casesJson.groups : [],
        cases: Array.isArray(casesJson.cases) ? casesJson.cases : [],
      });
      setLastGoodAt(refreshedAt);
      setOutage(false);
    } catch {
      if (epoch !== epochRef.current) return;
      // Any load failure, including the silent background refresh, keeps
      // the last good view on screen and marks the outage honestly.
      setOutage(true);
    }
  }, [clearView, router]);

  // First load and any viewer session change start from a clean view.
  useEffect(() => {
    clearView();
    void load();
  }, [operator, clearView, load]);

  // Server search on filter or debounced query change. A change resets the
  // extra loaded pages; a poll refresh keeps them.
  const filterKey = `${modeFilter}|${styleFilter}|${debouncedQuery}`;
  const filterKeyRef = useRef(filterKey);
  useEffect(() => {
    filtersRef.current = { mode: modeFilter, style: styleFilter, q: debouncedQuery };
    if (filterKeyRef.current === filterKey) return;
    filterKeyRef.current = filterKey;
    loadedExtraRef.current = [];
    epochRef.current += 1;
    setAffectedJobIds(null);
    void load();
  }, [filterKey, modeFilter, styleFilter, debouncedQuery, load]);

  // Poll every 15 seconds while the tab is visible (Section 7.4).
  useEffect(() => {
    const tick = () => {
      if (!document.hidden) void load();
    };
    const id = setInterval(tick, POLL_MS);
    return () => clearInterval(id);
  }, [load]);

  const loadMore = useCallback(async () => {
    if (loadingMore.current || !nextCursor) return;
    loadingMore.current = true;
    const epoch = epochRef.current;
    const filters = filtersRef.current;
    const active = hasActiveFilters(filters);
    try {
      const url = active
        ? buildSearchUrl(filters, PAGE_LIMIT, nextCursor)
        : `/api/podcast/jobs?limit=${PAGE_LIMIT}&cursor=${encodeURIComponent(nextCursor)}`;
      const res = await fetch(url, { cache: 'no-store' });
      if (epoch !== epochRef.current) return;
      if (res.status === 401) {
        clearView();
        router.refresh();
        return;
      }
      if (!res.ok) {
        setOutage(true);
        return;
      }
      const json = (await res.json()) as JobsResponse & SearchResponse;
      if (!Array.isArray(json.jobs) || json.dataAvailable === false) {
        setOutage(true);
        return;
      }
      const incoming = json.jobs as AnyJob[];
      loadedExtraRef.current = [...loadedExtraRef.current, ...incoming];
      setJobs((prev) => mergeJobs(prev ?? [], incoming));
      setNextCursor(json.nextCursor ?? null);
      if (json.counts) setCounts(toKpiCounts(json.counts));
      if (Array.isArray(json.guests)) setGuests(json.guests);
    } catch {
      if (epoch === epochRef.current) setOutage(true);
    } finally {
      loadingMore.current = false;
    }
  }, [clearView, nextCursor, router]);

  const openJob = useCallback(
    (jobId: string) => {
      if (typeof window !== 'undefined' && window.innerWidth >= 1024) {
        setDrawerJobId(jobId);
      } else {
        router.push(`/podcast/episodes/${jobId}`);
      }
    },
    [router]
  );

  const openAffected = useCallback((jobIds: string[]) => {
    if (jobIds.length === 0) return;
    setCaseFilter('all');
    setListStatus('all');
    setAffectedJobIds(jobIds);
    scrollToId('episode-list');
  }, []);

  const selectTile = useCallback((tile: KpiTileKey) => {
    setAffectedJobIds(null);
    if (tile === 'needs_attention' || tile === 'waiting_on_guests' || tile === 'delivery_outstanding') {
      setListStatus('all');
      setCaseFilter((current) => {
        const next: NeedsAttentionFilter =
          tile === 'needs_attention'
            ? 'failures'
            : tile === 'waiting_on_guests'
              ? 'waiting'
              : 'delivery';
        return current === next ? 'all' : next;
      });
      scrollToId('needs-attention');
    } else {
      setCaseFilter('all');
      setListStatus((current) => {
        const next: ListStatusFilter = tile === 'in_production' ? 'in_production' : 'live';
        return current === next ? 'all' : next;
      });
      scrollToId('episode-list');
    }
  }, []);

  const activeTile: KpiTileKey | null =
    caseFilter === 'failures'
      ? 'needs_attention'
      : caseFilter === 'waiting'
        ? 'waiting_on_guests'
        : caseFilter === 'delivery'
          ? 'delivery_outstanding'
          : listStatus === 'in_production'
            ? 'in_production'
            : listStatus === 'live'
              ? 'live'
              : null;

  const statusBar = (
    <DataStatusBar
      outage={outage}
      lastGoodAt={lastGoodAt}
      dashboardRefreshedAt={dashboardRefreshedAt}
      sourcesCheckedAt={intakeStatus?.lastSuccess ?? null}
      lastEpisodeActivityAt={lastUpdated}
      onRetry={() => void load()}
    />
  );
  const banner =
    intakeStatus !== undefined ? <IntakeStatusBanner intakeStatus={intakeStatus} /> : null;
  const boardSyncNotice = boardSyncing ? (
    <div
      role="status"
      className="inline-flex items-center gap-2 rounded-full border border-amber-200 bg-amber-50 px-3 py-1 text-caption text-amber-700"
    >
      <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
      Board syncing
    </div>
  ) : null;

  if (!summary || jobs === null) {
    // First load in flight shows the loading state; an outage with no last
    // good view shows only the honest status bar, never zeros or an empty
    // list.
    return (
      <div className="space-y-6">
        <PageHeader lastUpdated={lastUpdated} mounted={mounted} />
        {statusBar}
        {banner}
        {outage ? null : <LoadingState />}
      </div>
    );
  }

  // Text search, mode and style filtering run on the server (search route);
  // the tile lists below only narrow the server result for their own view.
  let visibleJobs = jobs;
  if (listStatus === 'in_production') {
    visibleJobs = jobs.filter(
      (j) => j.status !== 'complete' && j.status !== 'failed' && j.status !== 'queued_credit_out'
    );
  } else if (listStatus === 'live') {
    visibleJobs = jobs.filter((j) => j.status === 'complete');
  }
  if (affectedJobIds) {
    const wanted = new Set(affectedJobIds);
    visibleJobs = visibleJobs.filter((j) => wanted.has(j.jobId));
  }

  const grouped = new Map<string, AnyJob[]>();
  for (const status of ACTIVE_ORDER) grouped.set(status, []);
  grouped.set('queued_credit_out', []);
  grouped.set('failed', []);
  const published: AnyJob[] = [];
  for (const j of visibleJobs) {
    if (j.status === 'complete') {
      published.push(j);
    } else {
      grouped.get(j.status)?.push(j);
    }
  }
  const hasAnything = jobs.length > 0;
  const textOrFilterActive =
    query.trim().length > 0 || modeFilter !== 'all' || styleFilter !== 'all';

  return (
    <div className="space-y-6">
      <PageHeader lastUpdated={lastUpdated} mounted={mounted} />
      {statusBar}
      {boardSyncNotice}
      {banner}
      <NeedsAttention
        groups={casesData?.groups ?? []}
        cases={casesData?.cases ?? []}
        dataAvailable={casesData ? casesData.dataAvailable : undefined}
        viewerName={casesData?.viewerName ?? null}
        filter={caseFilter}
        onOpenAffected={openAffected}
        onAcknowledged={() => void load()}
      />
      <KpiRow
        summary={summary}
        operator={operator}
        counts={counts}
        activeTile={activeTile}
        onTileSelect={selectTile}
      />

      {!hasAnything && !textOrFilterActive ? (
        <EmptyState />
      ) : (
        <>
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1 rounded-full border border-gray-200 bg-white p-1">
              {['all', 'personal_podcast_style', 'interview_style_podcast'].map((m) => (
                <button
                  key={m}
                  onClick={() => setModeFilter(m)}
                  className={`rounded-full px-3 py-1 text-badge transition-colors ${
                    modeFilter === m
                      ? 'bg-brand-50 text-brand-700'
                      : 'text-gray-500 hover:text-gray-700'
                  }`}
                >
                  {m === 'all' ? 'All' : MODE_LABELS[m]}
                </button>
              ))}
            </div>
            <div className="flex items-center gap-1 rounded-full border border-gray-200 bg-white p-1 overflow-x-auto">
              {['all', 'counter_intuitive', 'vulnerable', 'provocative', 'passionate'].map((s) => (
                <button
                  key={s}
                  onClick={() => setStyleFilter(s)}
                  className={`whitespace-nowrap rounded-full px-3 py-1 text-badge transition-colors ${
                    styleFilter === s
                      ? 'bg-brand-50 text-brand-700'
                      : 'text-gray-500 hover:text-gray-700'
                  }`}
                >
                  {s === 'all' ? 'All styles' : STYLE_LABELS[s]}
                </button>
              ))}
            </div>
            <label className="relative flex-1 min-w-[180px] max-w-xs">
              <Search
                className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-400"
                aria-hidden="true"
              />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Search show, episode or guest"
                aria-label="Search every episode, show and guest by name"
                className="w-full rounded-full border border-gray-200 bg-white py-1.5 pl-9 pr-3 text-sm text-gray-700 placeholder:text-gray-400 focus:border-brand-300 focus:outline-none focus:ring-2 focus:ring-brand-100"
              />
            </label>
            {listStatus !== 'all' || affectedJobIds ? (
              <button
                type="button"
                onClick={() => {
                  setListStatus('all');
                  setAffectedJobIds(null);
                }}
                className="flex items-center gap-1 rounded-full border border-brand-300 bg-brand-50 px-3 py-1.5 text-badge text-brand-700 transition-colors hover:bg-brand-100"
              >
                {listStatus === 'in_production'
                  ? 'In production only'
                  : listStatus === 'live'
                    ? 'Live only'
                    : 'Affected episodes'}
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            ) : null}
            <button
              onClick={() => setBoard((b) => !b)}
              className="ml-auto hidden lg:flex items-center gap-2 rounded-full border border-gray-200 bg-white px-3 py-1.5 text-badge text-gray-600 transition-colors hover:border-brand-300 hover:text-gray-900"
              aria-pressed={board}
            >
              {board ? <List className="h-4 w-4" aria-hidden="true" /> : <LayoutGrid className="h-4 w-4" aria-hidden="true" />}
              {board ? 'List view' : 'Board view'}
            </button>
          </div>

          {guests.length > 0 ? (
            <section
              aria-label="Guest matches"
              className="rounded-2xl border border-gray-200 bg-white p-4"
            >
              <h2 className="text-section text-gray-900 mb-2">Guests</h2>
              <div className="flex flex-wrap gap-2">
                {guests.map((g) => (
                  <button
                    key={`${g.jobId}-${g.speakerIndex ?? 0}`}
                    type="button"
                    onClick={() => openJob(g.jobId)}
                    className="max-w-full truncate rounded-full border border-gray-200 bg-gray-50 px-3 py-1 text-left text-badge text-gray-700 transition-colors hover:border-brand-300 hover:text-gray-900 focus:outline-none focus:ring-2 focus:ring-brand-500"
                  >
                    {g.displayName || 'Guest'}
                    {g.showName
                      ? ` on ${g.showName}`
                      : g.episodeTitle
                        ? ` on ${g.episodeTitle}`
                        : ''}
                  </button>
                ))}
              </div>
              {!guestsAvailable ? (
                <p className="mt-2 text-caption text-gray-500">
                  Guest name search turns on when the Roundtable tables exist.
                </p>
              ) : null}
            </section>
          ) : null}

          <div id="episode-list" className="scroll-mt-24">
            {visibleJobs.length === 0 ? (
              <div className="rounded-2xl border border-dashed border-gray-200 bg-gray-50 px-4 py-8 text-center text-caption text-gray-500">
                {textOrFilterActive
                  ? 'No episodes match this search.'
                  : 'No episodes match this list.'}
              </div>
            ) : board ? (
              <BoardView jobs={visibleJobs} operator={operator} onOpen={openJob} />
            ) : (
              <div className="space-y-8" aria-live="polite">
                {[...ACTIVE_ORDER, 'queued_credit_out', 'failed'].map((status) => {
                  const rows = grouped.get(status) ?? [];
                  if (rows.length === 0) return null;
                  return (
                    <section key={status}>
                      <div className="mb-3 flex items-center gap-2">
                        <StagePill
                          status={status as PodcastStatus}
                          queueState={status === 'queued_credit_out' ? 'held' : 'none'}
                        />
                        <span className="text-caption text-gray-500">{rows.length}</span>
                      </div>
                      <div className="space-y-2">
                        {rows.map((j) => (
                          <EpisodeRow key={j.jobId} job={j} operator={operator} onOpen={openJob} />
                        ))}
                      </div>
                    </section>
                  );
                })}

                {published.length > 0 ? (
                  <section>
                    <h2 className="text-section text-gray-900 mb-3">Published</h2>
                    <div className="space-y-2">
                      {published.map((j) => (
                        <EpisodeRow key={j.jobId} job={j} operator={operator} onOpen={openJob} />
                      ))}
                    </div>
                  </section>
                ) : null}

                {nextCursor ? (
                  <button
                    onClick={() => void loadMore()}
                    className="rounded-xl border border-gray-200 bg-white px-4 py-2 text-sm font-medium text-gray-600 transition-colors hover:border-brand-300 hover:text-gray-900"
                  >
                    Load more
                  </button>
                ) : null}
              </div>
            )}
          </div>
        </>
      )}

      {drawerJobId ? (
        <EpisodeDrawer jobId={drawerJobId} operator={operator} onClose={() => setDrawerJobId(null)} />
      ) : null}
    </div>
  );
}

function PageHeader({ lastUpdated, mounted }: { lastUpdated: string | null; mounted: boolean }) {
  return (
    <div className="flex flex-wrap items-end justify-between gap-2">
      <div>
        <h1 className="text-page-title text-gray-900">Podcast Studio</h1>
        <p className="text-caption text-gray-500">Every episode, from submission to published.</p>
      </div>
      {mounted && lastUpdated ? (
        <span className="timestamp-only font-mono text-gray-400">
          Updated {relativeTime(lastUpdated)}
        </span>
      ) : null}
    </div>
  );
}

/**
 * Board view (desktop only): display-only kanban columns per stage using
 * the .kanban-scroll conventions. No drag and drop; columns never mutate
 * the pipeline (Section 7.1 guardrail).
 */
function BoardView({
  jobs,
  operator,
  onOpen,
}: {
  jobs: AnyJob[];
  operator: boolean;
  onOpen: (jobId: string) => void;
}) {
  const columns = PIPELINE_ORDER.map((status) => ({
    status,
    rows: jobs.filter((j) => j.status === status),
  }));
  const held = jobs.filter((j) => j.status === 'queued_credit_out');
  const failed = jobs.filter((j) => j.status === 'failed');
  const extra: Array<{ status: PodcastStatus; rows: AnyJob[] }> = [];
  if (held.length > 0) extra.push({ status: 'queued_credit_out', rows: held });
  if (failed.length > 0) extra.push({ status: 'failed', rows: failed });

  return (
    <div className="relative">
      <div className="kanban-scroll overflow-x-auto pb-3">
        <div className="flex gap-4 min-w-max">
          {[...columns, ...extra].map(({ status, rows }) => {
            const meta = stageMetaFor(status, status === 'queued_credit_out' ? 'held' : 'none');
            const gradient =
              COLUMN_GRADIENTS[status] ?? 'linear-gradient(135deg, #6B7280, #4B5563)';
            return (
              <div key={status} className="w-[280px] flex-shrink-0">
                <div
                  className="mb-3 flex items-center justify-between rounded-full px-3 py-1.5 text-white shadow-pill"
                  style={{ background: gradient }}
                >
                  <span className="text-badge font-medium">{meta.clientLabel}</span>
                  <span className="text-badge">{rows.length}</span>
                </div>
                <div className="space-y-2">
                  {rows.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-gray-200 bg-gray-50 px-3 py-6 text-center text-caption text-gray-400">
                      Empty
                    </div>
                  ) : (
                    rows.map((j) => (
                      <button
                        key={j.jobId}
                        onClick={() => onOpen(j.jobId)}
                        className="w-full rounded-xl border border-gray-200 bg-white p-3 text-left transition-all hover:-translate-y-0.5 hover:shadow-lg focus:outline-none focus:ring-2 focus:ring-brand-500"
                      >
                        <div className="text-label font-medium text-gray-900 truncate">
                          {j.episodeTitle ?? 'Untitled, in progress'}
                        </div>
                        <div className="text-caption text-gray-500 truncate">
                          {`${j.submitterFirstName ?? ''} ${j.submitterLastName ?? ''}`.trim() || 'Submitter'}
                        </div>
                        <div className="mt-1 text-caption text-gray-400">
                          {MODE_LABELS[j.mode]} · {STYLE_LABELS[j.style]}
                        </div>
                        {operator ? (
                          <div className="mt-1 font-mono text-xs text-gray-500">
                            ${((j as { costAccruedUsd?: number }).costAccruedUsd ?? 0).toFixed(2)}
                          </div>
                        ) : null}
                      </button>
                    ))
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
