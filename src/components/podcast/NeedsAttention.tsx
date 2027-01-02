'use client';

/**
 * Needs attention (F49): pinned above the board. Lists overdue, failed,
 * unconfirmed and stale cases sorted by guests affected then by age. Waiting
 * on guests keeps its own list and is never shown in red. Every row says who
 * is waiting, what happened, who can fix it, the oldest wait and the owner,
 * with Open affected episodes and Acknowledge. Acknowledge posts the shared
 * contract event case_acknowledged with the viewer's name to the cases route.
 */

import { useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Clock } from 'lucide-react';
import { absoluteTime, parseEngineTime, relativeTime } from '@/lib/podcast/format';

export interface PodcastCaseView {
  caseId: string;
  journeyId?: string | null;
  clientId?: string | null;
  clientLabel?: string | null;
  showName?: string | null;
  jobId?: string | null;
  jobIds?: string[] | null;
  handoff?: number | null;
  kind?: string | null;
  cause?: string | null;
  state?: string | null;
  owner?: string | null;
  canFixIt?: string | null;
  openedAt?: string | null;
  acknowledgedBy?: string | null;
  acknowledgedAt?: string | null;
  lastCheckedAt?: string | null;
  lastAction?: string | null;
  lastActionBy?: string | null;
  lastActionAt?: string | null;
  outcome?: string | null;
  resolvedAt?: string | null;
  waitingOn?: string | null;
  category?: string | null;
  affectedGuests?: number | null;
  affectedJobIds?: string[] | null;
  whoIsWaiting?: string | null;
  whatHappened?: string | null;
}

export interface CaseGroupView {
  clientId?: string | null;
  clientLabel?: string | null;
  showName?: string | null;
  cause?: string | null;
  kind?: string | null;
  category?: string | null;
  waitingOn?: string | null;
  state?: string | null;
  handoff?: number | null;
  owner?: string | null;
  canFixIt?: string | null;
  openedAt?: string | null;
  acknowledgedBy?: string | null;
  affectedGuests?: number | null;
  affectedJobIds?: string[] | null;
  caseIds?: string[] | null;
  count?: number | null;
  cases?: PodcastCaseView[] | null;
  whoIsWaiting?: string | null;
  whatHappened?: string | null;
}

export type NeedsAttentionFilter = 'all' | 'failures' | 'waiting' | 'delivery';

interface AttentionRow {
  key: string;
  whoIsWaiting: string;
  whatHappened: string;
  canFixIt: string;
  owner: string;
  oldestAt: string | null;
  affectedGuests: number;
  affectedJobIds: string[];
  caseIds: string[];
  waitingOnGuest: boolean;
  delivery: boolean;
  acknowledgedBy: string | null;
}

function stringList(value: string[] | null | undefined): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v.length > 0);
}

function unique(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (!seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

function firstString(...values: Array<string | null | undefined>): string | null {
  for (const v of values) {
    if (typeof v === 'string' && v.trim().length > 0) return v.trim();
  }
  return null;
}

/** Show a machine kind such as delivery_failed as plain words. */
function humanCopy(value: string): string {
  const cleaned = value.replace(/[_-]+/g, ' ').trim();
  if (cleaned.length === 0) return value;
  return cleaned.charAt(0).toUpperCase() + cleaned.slice(1);
}

function kindWaitsOnGuest(kindRaw: string): boolean {
  const k = kindRaw.trim().toLowerCase();
  if (k.length === 0) return false;
  // Same split as cases.ts classifyCaseKind: review, approval and other
  // person waits (such as waiting_on_person) are kept apart; only a wait on
  // the guest belongs in the waiting list.
  if (k.includes('review') || k.includes('approval')) return false;
  if (!k.includes('wait')) return false;
  return (
    k.includes('guest') ||
    k.includes('voice') ||
    k.includes('group') ||
    k.includes('answer') ||
    k.includes('record') ||
    k.includes('input') ||
    k === 'waiting'
  );
}

function classify(source: {
  category?: string | null;
  kind?: string | null;
  waitingOn?: string | null;
  handoff?: number | null;
}): { waitingOnGuest: boolean; delivery: boolean } {
  const category = (source.category ?? '').toLowerCase();
  const kind = (source.kind ?? '').toLowerCase();
  const waitingOn = (source.waitingOn ?? '').toLowerCase();
  // waitingOn person is set on every failure category by cases.ts; only the
  // waiting_on_guest category (or guest waiter) is a waiting list row.
  const waitingOnGuest =
    category.length > 0 ? category === 'waiting_on_guest' : waitingOn === 'guest' || kindWaitsOnGuest(kind);
  const delivery = category === 'unconfirmed' || source.handoff === 9 || kind.includes('deliver');
  return { waitingOnGuest, delivery };
}

function oldestOf(values: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  let bestMs = Number.POSITIVE_INFINITY;
  for (const v of values) {
    if (!v) continue;
    const ms = parseEngineTime(v)?.getTime();
    if (ms === undefined || Number.isNaN(ms)) continue;
    if (ms < bestMs) {
      bestMs = ms;
      best = v;
    }
  }
  return best;
}

function rowsFromGroups(groups: CaseGroupView[]): AttentionRow[] {
  return groups.map((g, index) => {
    const nested = Array.isArray(g.cases) ? g.cases : [];
    const cls = classify(g);
    const nestedClasses = nested.map((c) => classify(c));
    const affectedJobIds = unique([
      ...stringList(g.affectedJobIds),
      ...nested.flatMap((c) => [...stringList(c.affectedJobIds), ...stringList(c.jobIds), c.jobId ?? '']),
    ].filter(Boolean));
    const caseIds = unique([...stringList(g.caseIds), ...nested.map((c) => c.caseId).filter(Boolean)]);
    const affectedGuests =
      typeof g.affectedGuests === 'number' && Number.isFinite(g.affectedGuests)
        ? g.affectedGuests
        : typeof g.count === 'number' && Number.isFinite(g.count)
          ? g.count
          : Math.max(affectedJobIds.length, caseIds.length, 1);
    const nestedAcknowledged =
      nested.length > 0 && nested.every((c) => firstString(c.acknowledgedBy) !== null)
        ? firstString(nested[0].acknowledgedBy)
        : null;
    return {
      key: caseIds.join(',') || `group-${index}-${firstString(g.showName, g.cause, g.kind) ?? 'case'}`,
      whoIsWaiting:
        firstString(g.whoIsWaiting, g.showName, g.clientLabel) ?? 'Guest',
      whatHappened: humanCopy(
        firstString(g.whatHappened, g.cause, g.kind) ?? 'Open case'
      ),
      canFixIt: firstString(g.canFixIt, g.owner) ?? 'Unassigned',
      owner: firstString(g.owner) ?? 'Unassigned',
      oldestAt: g.openedAt ?? null,
      affectedGuests,
      affectedJobIds,
      caseIds,
      waitingOnGuest: cls.waitingOnGuest || nestedClasses.some((c) => c.waitingOnGuest),
      delivery: cls.delivery || nestedClasses.some((c) => c.delivery),
      acknowledgedBy: firstString(g.acknowledgedBy, nestedAcknowledged),
    };
  });
}

function rowsFromCases(cases: PodcastCaseView[]): AttentionRow[] {
  const grouped = new Map<string, PodcastCaseView[]>();
  for (const c of cases) {
    const key = [
      c.clientId ?? c.clientLabel ?? '',
      c.showName ?? '',
      c.cause ?? c.kind ?? 'open',
    ].join('|');
    const list = grouped.get(key);
    if (list) list.push(c);
    else grouped.set(key, [c]);
  }
  return Array.from(grouped.values()).map((list, index) => {
    const first = list[0];
    const cls = classify(first);
    const affectedJobIds = unique(
      list.flatMap((c) => [...stringList(c.affectedJobIds), ...stringList(c.jobIds), c.jobId ?? '']).filter(Boolean)
    );
    const caseIds = unique(list.map((c) => c.caseId).filter(Boolean));
    const affectedGuests = Math.max(
      ...list.map((c) => (typeof c.affectedGuests === 'number' ? c.affectedGuests : 0)),
      affectedJobIds.length,
      caseIds.length,
      1
    );
    const acknowledgedBy =
      list.every((c) => firstString(c.acknowledgedBy) !== null)
        ? firstString(list[0].acknowledgedBy)
        : null;
    return {
      key: caseIds.join(',') || `case-${index}`,
      whoIsWaiting:
        firstString(first.whoIsWaiting, first.showName, first.clientLabel) ?? 'Guest',
      whatHappened: humanCopy(
        firstString(first.whatHappened, first.cause, first.kind) ?? 'Open case'
      ),
      canFixIt: firstString(first.canFixIt, first.owner) ?? 'Unassigned',
      owner: firstString(first.owner) ?? 'Unassigned',
      oldestAt: oldestOf(list.map((c) => c.openedAt)),
      affectedGuests,
      affectedJobIds,
      caseIds,
      waitingOnGuest: list.some((c) => classify(c).waitingOnGuest),
      delivery: list.some((c) => classify(c).delivery),
      acknowledgedBy,
    };
  });
}

function sortRows(rows: AttentionRow[]): AttentionRow[] {
  return [...rows].sort((a, b) => {
    if (b.affectedGuests !== a.affectedGuests) return b.affectedGuests - a.affectedGuests;
    const at = parseEngineTime(a.oldestAt)?.getTime() ?? Number.POSITIVE_INFINITY;
    const bt = parseEngineTime(b.oldestAt)?.getTime() ?? Number.POSITIVE_INFINITY;
    return at - bt;
  });
}

function makeEventId(): string {
  const time = Date.now().toString(36).toUpperCase();
  const rand = Math.random().toString(36).slice(2, 12).toUpperCase().padEnd(10, '0');
  return `CASEACK-${time}-${rand}`;
}

function AttentionCard({
  row,
  tone,
  mounted,
  pending,
  acknowledged,
  error,
  onOpen,
  onAck,
}: {
  row: AttentionRow;
  tone: 'failure' | 'waiting';
  mounted: boolean;
  pending: boolean;
  acknowledged: string | null;
  error: boolean;
  onOpen: (jobIds: string[]) => void;
  onAck: (row: AttentionRow) => void;
}) {
  const waitingCopy =
    mounted && row.oldestAt ? relativeTime(row.oldestAt) || absoluteTime(row.oldestAt) : '';
  return (
    <li
      className={`min-w-0 rounded-2xl border bg-white p-4 shadow-card ${
        tone === 'failure' ? 'border-red-200' : 'border-gray-200'
      }`}
    >
      <div className="flex min-w-0 flex-col gap-3 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0 flex-1 space-y-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span
              className={`flex-shrink-0 rounded-full px-2 py-0.5 text-xs font-medium ${
                tone === 'failure' ? 'bg-red-50 text-red-700' : 'bg-sky-50 text-sky-700'
              }`}
            >
              {tone === 'failure' ? 'Needs attention' : 'Waiting on guest'}
            </span>
            <span className="min-w-0 break-words text-label font-semibold text-gray-900">
              {row.whoIsWaiting}
            </span>
          </div>
          <dl className="grid min-w-0 grid-cols-1 gap-x-4 gap-y-1 text-caption text-gray-600 sm:grid-cols-2">
            <div className="min-w-0">
              <dt className="inline text-gray-400">What happened: </dt>
              <dd className="inline break-words">{row.whatHappened}</dd>
            </div>
            <div className="min-w-0">
              <dt className="inline text-gray-400">Who can fix it: </dt>
              <dd className="inline break-words">{row.canFixIt}</dd>
            </div>
            <div className="min-w-0">
              <dt className="inline text-gray-400">Owner: </dt>
              <dd className="inline break-words">{row.owner}</dd>
            </div>
            <div className="min-w-0">
              <dt className="inline text-gray-400">Oldest wait: </dt>
              <dd
                className="inline"
                title={mounted ? absoluteTime(row.oldestAt) || undefined : undefined}
              >
                {waitingCopy || 'unknown'}
              </dd>
            </div>
            <div className="min-w-0">
              <dt className="inline text-gray-400">Guests affected: </dt>
              <dd className="inline">{row.affectedGuests}</dd>
            </div>
          </dl>
          {acknowledged ? (
            <div className="text-caption text-emerald-700">Acknowledged by {acknowledged}</div>
          ) : null}
          {error ? (
            <div className="text-caption text-red-600" role="alert">
              Could not acknowledge. Try again.
            </div>
          ) : null}
        </div>
        <div className="flex min-w-0 flex-col gap-2 sm:flex-row lg:flex-shrink-0">
          <button
            type="button"
            onClick={() => onOpen(row.affectedJobIds)}
            disabled={row.affectedJobIds.length === 0}
            className="rounded-xl border border-gray-200 bg-white px-3 py-1.5 text-sm font-medium text-gray-700 transition-colors hover:border-brand-300 hover:text-gray-900 focus:outline-none focus:ring-2 focus:ring-brand-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Open affected episodes
          </button>
          <button
            type="button"
            onClick={() => onAck(row)}
            disabled={pending || acknowledged !== null || row.caseIds.length === 0}
            className="rounded-xl border border-gray-900 bg-gray-900 px-3 py-1.5 text-sm font-medium text-white transition-colors hover:bg-gray-800 focus:outline-none focus:ring-2 focus:ring-brand-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {pending ? 'Acknowledging...' : acknowledged !== null ? 'Acknowledged' : 'Acknowledge'}
          </button>
        </div>
      </div>
    </li>
  );
}

export default function NeedsAttention({
  groups,
  cases,
  dataAvailable,
  viewerName,
  filter = 'all',
  onOpenAffected,
  onAcknowledged,
}: {
  groups?: CaseGroupView[] | null;
  cases?: PodcastCaseView[] | null;
  dataAvailable?: boolean;
  viewerName?: string | null;
  filter?: NeedsAttentionFilter;
  onOpenAffected?: (jobIds: string[]) => void;
  onAcknowledged?: () => void;
}) {
  const [mounted, setMounted] = useState(false);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [acked, setAcked] = useState<Record<string, string>>({});
  const [errorKey, setErrorKey] = useState<string | null>(null);

  useEffect(() => setMounted(true), []);

  const rows = useMemo(() => {
    const groupList = Array.isArray(groups) ? groups : [];
    if (groupList.length > 0) return rowsFromGroups(groupList);
    return rowsFromCases(Array.isArray(cases) ? cases : []);
  }, [groups, cases]);

  const failureRowsAll = useMemo(() => sortRows(rows.filter((r) => !r.waitingOnGuest)), [rows]);
  const waitingRowsAll = useMemo(() => sortRows(rows.filter((r) => r.waitingOnGuest)), [rows]);

  const failureRows =
    filter === 'waiting'
      ? []
      : filter === 'delivery'
        ? failureRowsAll.filter((r) => r.delivery)
        : failureRowsAll;
  const waitingRows = filter === 'waiting' || filter === 'all' ? waitingRowsAll : [];

  const acknowledge = async (row: AttentionRow) => {
    if (row.caseIds.length === 0 || pendingKey !== null) return;
    setPendingKey(row.key);
    setErrorKey(null);
    // Shared event contract: source podcast-event, sender-made event_id, event
    // name and at. The cases route saves it to events/ beside the job database
    // before anything acts on it and re-derives the viewer's name from the
    // authenticated session.
    const event = {
      source: 'podcast-event',
      event_id: makeEventId(),
      event: 'case_acknowledged',
      at: new Date().toISOString(),
      data: {
        case_ids: row.caseIds,
        by: viewerName ?? null,
      },
    };
    try {
      const res = await fetch('/api/podcast/cases', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(event),
      });
      if (!res.ok) throw new Error('acknowledge failed');
      const json = (await res.json().catch(() => null)) as { ok?: boolean } | null;
      if (json && json.ok === false) throw new Error('acknowledge refused');
      setAcked((prev) => ({ ...prev, [row.key]: viewerName ?? 'viewer' }));
      onAcknowledged?.();
    } catch {
      setErrorKey(row.key);
    } finally {
      setPendingKey(null);
    }
  };

  if (rows.length === 0) {
    if (dataAvailable === false) {
      return (
        <section
          id="needs-attention"
          className="scroll-mt-24 rounded-2xl border border-gray-200 bg-white/60 px-4 py-3 text-caption text-gray-500"
        >
          Needs attention is not available yet.
        </section>
      );
    }
    return null;
  }

  const failureTitle = filter === 'delivery' ? 'Delivery outstanding' : 'Needs attention';

  if (failureRows.length === 0 && waitingRows.length === 0) {
    if (filter === 'all') return null;
    const emptyTitle =
      filter === 'delivery'
        ? 'Delivery outstanding'
        : filter === 'waiting'
          ? 'Waiting on guests'
          : 'Needs attention';
    return (
      <section
        id="needs-attention"
        className="scroll-mt-24 rounded-2xl border border-gray-200 bg-white/70 px-4 py-3 text-caption text-gray-500"
      >
        {emptyTitle}: no open cases match this list.
      </section>
    );
  }

  return (
    <div id="needs-attention" className="scroll-mt-24 space-y-4">
      {failureRows.length > 0 ? (
        <section
          aria-labelledby="needs-attention-heading"
          className="min-w-0 rounded-2xl border border-gray-200 bg-white/70 p-4 shadow-card"
        >
          <div className="mb-3 flex flex-wrap items-center gap-2">
            <AlertTriangle className="h-5 w-5 flex-shrink-0 text-red-600" aria-hidden="true" />
            <h2 id="needs-attention-heading" className="text-section text-gray-900">
              {failureTitle}
            </h2>
            <span className="rounded-full bg-red-50 px-2 py-0.5 text-xs font-medium text-red-700">
              {failureRows.length}
            </span>
          </div>
          <ul className="min-w-0 space-y-2">
            {failureRows.map((row) => (
              <AttentionCard
                key={row.key}
                row={row}
                tone="failure"
                mounted={mounted}
                pending={pendingKey === row.key}
                acknowledged={row.acknowledgedBy ?? acked[row.key] ?? null}
                error={errorKey === row.key}
                onOpen={(jobIds) => onOpenAffected?.(jobIds)}
                onAck={(r) => void acknowledge(r)}
              />
            ))}
          </ul>
        </section>
      ) : null}

      {waitingRows.length > 0 ? (
        <section
          id="waiting-on-guests"
          aria-labelledby="waiting-on-guests-heading"
          className="min-w-0 rounded-2xl border border-gray-200 bg-white/70 p-4 shadow-card"
        >
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <Clock className="h-5 w-5 flex-shrink-0 text-sky-600" aria-hidden="true" />
            <h2 id="waiting-on-guests-heading" className="text-section text-gray-900">
              Waiting on guests
            </h2>
            <span className="rounded-full bg-sky-50 px-2 py-0.5 text-xs font-medium text-sky-700">
              {waitingRows.length}
            </span>
          </div>
          <p className="mb-2 text-caption text-gray-500">
            A person waiting on a guest is not a failure.
          </p>
          <ul className="min-w-0 space-y-2">
            {waitingRows.map((row) => (
              <AttentionCard
                key={row.key}
                row={row}
                tone="waiting"
                mounted={mounted}
                pending={pendingKey === row.key}
                acknowledged={row.acknowledgedBy ?? acked[row.key] ?? null}
                error={errorKey === row.key}
                onOpen={(jobIds) => onOpenAffected?.(jobIds)}
                onAck={(r) => void acknowledge(r)}
              />
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
