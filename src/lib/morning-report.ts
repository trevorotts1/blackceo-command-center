/**
 * CORE-20 — morning report event helpers, shared by the overview card and
 * its unit test. Lives outside `src/app/` because Next.js route/page files
 * may only export route handlers / the page (TS2344 on any extra export).
 *
 * CORE-18's daily job records one `events` row per send with type
 * `owner_morning_report_sent` and the report text as `message`; the overview
 * card renders the newest and is absent when there is none.
 *
 * DEC8 WS18: the type MUST stay byte-identical to the job's own
 * `MORNING_REPORT_SENT_EVENT` (`src/lib/jobs/owner-morning-report.ts`). The two
 * constants drifted once (`owner_morning_report` vs `owner_morning_report_sent`)
 * and the card could never appear; `tests/unit/core-20-head-names-and-morning-report.test.ts`
 * and `tests/unit/dec6-morning-report-truthful.test.ts` assert they are equal.
 * This module stays dependency-free (a client component imports it), so it
 * cannot import the job to derive the value.
 */

export const MORNING_REPORT_EVENT_TYPE = 'owner_morning_report_sent';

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
