/**
 * CORE-20 — morning report event helpers, shared by the overview card and
 * its unit test. Lives outside `src/app/` because Next.js route/page files
 * may only export route handlers / the page (TS2344 on any extra export).
 *
 * CORE-18's daily job records one `events` row per send with type
 * `owner_morning_report` and the report text as `message`; the overview card
 * renders the newest and is absent when there is none.
 */

export const MORNING_REPORT_EVENT_TYPE = 'owner_morning_report';

/** The latest morning-report row, or null when none has been recorded. */
export function latestMorningReport<T extends { type: string; created_at: string }>(
  rows: T[],
): T | null {
  let latest: T | null = null;
  for (const row of rows) {
    if (row.type !== MORNING_REPORT_EVENT_TYPE) continue;
    if (!latest || row.created_at > latest.created_at) latest = row;
  }
  return latest;
}
