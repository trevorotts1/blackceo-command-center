'use client';

/**
 * Podcast data status bar (F07).
 *
 * Always shows three clocks: when the dashboard last refreshed from the
 * server, when the survey sources were last checked (intakeStatus
 * lastSuccess), and when the episode list last changed (jobs response
 * lastUpdatedAt). Every clock comes from server data or the timestamp of a
 * completed load, never from render time, so a page reload cannot make an
 * old check look new. During an outage the bar says so and offers Retry now.
 */

import { useEffect, useState } from 'react';
import { absoluteTime, relativeTime } from '@/lib/podcast/format';

export interface DataStatusBarProps {
  outage: boolean;
  /** ISO time of the last good data view; named in the outage message. */
  lastGoodAt: string | null;
  /** ISO time of the last completed dashboard fetch. */
  dashboardRefreshedAt: string | null;
  /** ISO time of the last successful survey intake check. */
  sourcesCheckedAt: string | null;
  /** ISO time of the last episode list change. */
  lastEpisodeActivityAt: string | null;
  onRetry: () => void;
}

export function DataStatusBar({
  outage,
  lastGoodAt,
  dashboardRefreshedAt,
  sourcesCheckedAt,
  lastEpisodeActivityAt,
  onRetry,
}: DataStatusBarProps) {
  // Relative times render only after mount so the server and browser clocks
  // never disagree during hydration.
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);

  const clock = (at: string | null, fallback: string) => {
    if (!mounted) return null;
    return relativeTime(at) || fallback;
  };
  const titleFor = (at: string | null) => (mounted ? absoluteTime(at) || undefined : undefined);
  const lastGoodCopy = mounted ? relativeTime(lastGoodAt) || 'an earlier time' : 'an earlier time';

  return (
    <div className="space-y-2">
      {outage ? (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          <span>
            {lastGoodAt
              ? `Data unavailable. Showing the last good view from ${lastGoodCopy}.`
              : 'Data unavailable. No previous view is available yet.'}
          </span>
          <button
            type="button"
            onClick={onRetry}
            className="rounded-lg border border-red-300 bg-white px-3 py-1 text-sm font-medium text-red-700 transition-colors hover:bg-red-100 focus:outline-none focus:ring-2 focus:ring-red-400"
          >
            Retry now
          </button>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-caption text-gray-500">
        <span className="timestamp-only font-mono" title={titleFor(dashboardRefreshedAt)}>
          Dashboard refreshed {clock(dashboardRefreshedAt, 'not yet')}
        </span>
        <span className="timestamp-only font-mono" title={titleFor(sourcesCheckedAt)}>
          Sources checked {clock(sourcesCheckedAt, 'unknown')}
        </span>
        <span className="timestamp-only font-mono" title={titleFor(lastEpisodeActivityAt)}>
          Last episode activity {clock(lastEpisodeActivityAt, 'none yet')}
        </span>
      </div>
    </div>
  );
}
