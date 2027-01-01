'use client';

/**
 * F57 drop-off report body: reads GET /api/podcast/dropoff (operators only,
 * read-only over the podcast_journey table) and shows, for each product and
 * each lead source, the count and the percent at every step of the guest
 * journey, plus time spent waiting on people apart from time in production.
 * A missing journey table shows an honest empty state, never zeros.
 */

import { useCallback, useEffect, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { ErrorState, LoadingState } from '@/components/podcast/states';
import type { DropoffData, DropoffGroup } from '@/app/api/podcast/dropoff/types';

const STEP_COLUMNS: Array<{ key: keyof DropoffGroup['steps']; label: string }> = [
  { key: 'starts', label: 'Starts' },
  { key: 'finishedSurveys', label: 'Finished surveys' },
  { key: 'savedAnswers', label: 'Saved answers' },
  { key: 'micPermissionRefusals', label: 'Mic permission refusals' },
  { key: 'goodRecordings', label: 'Good recordings' },
  { key: 'published', label: 'Published' },
  { key: 'confirmedDelivered', label: 'Confirmed delivered' },
];

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '0 min';
  if (seconds < 60) return `${Math.round(seconds)} s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest > 0 ? `${hours} h ${rest} min` : `${hours} h`;
}

function averageDuration(totalSeconds: number, journeys: number): string {
  if (journeys <= 0) return '0 min';
  return formatDuration(totalSeconds / journeys);
}

function TimeCard({
  title,
  value,
  caption,
}: {
  title: string;
  value: string;
  caption: string;
}) {
  return (
    <div className="rounded-2xl border border-gray-200 bg-white p-4 sm:p-5 shadow-card">
      <div className="text-label text-gray-500">{title}</div>
      <div className="mt-1 text-page-title text-gray-900">{value}</div>
      <div className="text-caption text-gray-500">{caption}</div>
    </div>
  );
}

function GroupTable({
  heading,
  rowLabel,
  groups,
}: {
  heading: string;
  rowLabel: string;
  groups: DropoffGroup[];
}) {
  if (groups.length === 0) return null;
  return (
    <section aria-label={heading}>
      <h2 className="text-section text-gray-900 mb-3">{heading}</h2>
      <div className="overflow-x-auto rounded-2xl border border-gray-200 bg-white shadow-card">
        <table className="min-w-full text-left">
          <thead className="border-b border-gray-100">
            <tr className="text-caption text-gray-500">
              <th scope="col" className="px-4 py-3 font-medium">{rowLabel}</th>
              {STEP_COLUMNS.map((step) => (
                <th key={step.key} scope="col" className="px-4 py-3 font-medium whitespace-nowrap">
                  {step.label}
                </th>
              ))}
              <th scope="col" className="px-4 py-3 font-medium whitespace-nowrap">
                Waiting on people
              </th>
              <th scope="col" className="px-4 py-3 font-medium whitespace-nowrap">
                In production
              </th>
            </tr>
          </thead>
          <tbody>
            {groups.map((group) => (
              <tr key={group.key} className="border-b border-gray-50 last:border-0">
                <th scope="row" className="px-4 py-3 text-body font-medium text-gray-900 whitespace-nowrap">
                  {group.label}
                </th>
                {STEP_COLUMNS.map((step) => {
                  const cell = group.steps[step.key];
                  return (
                    <td key={step.key} className="px-4 py-3 whitespace-nowrap">
                      <span className="font-mono text-sm text-gray-900">{cell.count}</span>
                      <span className="ml-1 text-caption text-gray-500">({cell.percent}%)</span>
                    </td>
                  );
                })}
                <td className="px-4 py-3 text-sm text-gray-700 whitespace-nowrap">
                  {formatDuration(group.waitingSeconds)}
                </td>
                <td className="px-4 py-3 text-sm text-gray-700 whitespace-nowrap">
                  {formatDuration(group.productionSeconds)}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export default function DropoffReport() {
  const [data, setData] = useState<DropoffData | null>(null);
  const [error, setError] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    setRefreshing(true);
    try {
      const res = await fetch('/api/podcast/dropoff', { cache: 'no-store' });
      if (!res.ok) throw new Error('bad status');
      const json = (await res.json()) as DropoffData;
      setData(json);
      setError(false);
    } catch {
      setError(true);
    } finally {
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  if (error && data === null) return <ErrorState onRetry={() => void load()} />;
  if (data === null) return <LoadingState rows={4} kpis={0} />;

  const time = data.time;
  const unavailable = !data.dataAvailable || time === null;

  return (
    <div className="space-y-8">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="text-caption text-gray-500 max-w-3xl">
          Built read-only from the podcast_journey table. Each step shows the count of journeys
          with that evidence and the percent of the starts in the same row. Waiting on people is
          time in waiting_on_person rows owned by a guest or an operator plus paused production
          time; production is handoff 5 (writing and artwork) and handoff 6 (voice and audio)
          with that paused time removed.
        </p>
        <button
          type="button"
          onClick={() => void load()}
          disabled={refreshing}
          className="flex items-center gap-2 rounded-xl border border-gray-200 bg-white px-3 py-1.5 text-badge text-gray-600 transition-colors hover:border-brand-300 hover:text-gray-900 disabled:opacity-60"
        >
          <RefreshCw
            className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`}
            aria-hidden="true"
          />
          Refresh
        </button>
      </div>

      {error ? (
        <div className="rounded-2xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-800 flex items-center justify-between gap-4">
          <span>Could not refresh. Showing the last good view.</span>
          <button
            type="button"
            onClick={() => void load()}
            className="text-sm font-medium text-amber-800 underline underline-offset-2 hover:text-amber-900"
          >
            Retry
          </button>
        </div>
      ) : null}

      {unavailable || time === null ? (
        <div className="rounded-2xl border border-dashed border-gray-200 bg-gray-50 px-6 py-12 text-center">
          <p className="text-body text-gray-600 max-w-md mx-auto">
            The journey table is not readable on this box yet, so no figures are shown. Numbers
            appear here as soon as the engine records journeys.
          </p>
        </div>
      ) : data.journeys === 0 ? (
        <div className="rounded-2xl border border-dashed border-gray-200 bg-gray-50 px-6 py-12 text-center">
          <p className="text-body text-gray-600 max-w-md mx-auto">
            No journeys recorded yet. The first guest who starts the survey will appear here.
          </p>
        </div>
      ) : (
        <>
          <section aria-label="Time waiting on people apart from production">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <TimeCard
                title="Waiting on people"
                value={formatDuration(time.waitingSeconds)}
                caption={`${time.journeysWaiting} journeys waited, about ${averageDuration(
                  time.waitingSeconds,
                  time.journeysWaiting
                )} each`}
              />
              <TimeCard
                title="In production"
                value={formatDuration(time.productionSeconds)}
                caption={`${time.journeysInProduction} journeys in production, about ${averageDuration(
                  time.productionSeconds,
                  time.journeysInProduction
                )} each`}
              />
            </div>
          </section>

          <GroupTable heading="By product" rowLabel="Product" groups={data.byProduct} />
          <GroupTable heading="By lead source" rowLabel="Lead source" groups={data.byLeadSource} />
        </>
      )}
    </div>
  );
}
