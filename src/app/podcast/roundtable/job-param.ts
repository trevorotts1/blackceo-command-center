/**
 * Which Roundtable episode the page link names. Kept beside page.tsx because
 * Next.js page files may only export the page and its route config.
 */

const JOB_ID_PATTERN = /^pj_[A-Za-z0-9_-]{1,64}$/;

export type RoundtableJobParam =
  | { kind: 'newest' }
  | { kind: 'episode'; jobId: string }
  | { kind: 'invalid' };

/**
 * Decide which episode ?job_id names. No parameter opens the newest
 * roundtable. A parameter that is present but not a valid episode id is
 * invalid and must never fall back to the newest episode.
 */
export function resolveRoundtableJobParam(raw: string | string[] | undefined): RoundtableJobParam {
  if (raw === undefined) return { kind: 'newest' };
  const value = ((Array.isArray(raw) ? raw[0] : raw) ?? '').trim();
  if (value.length === 0 || !JOB_ID_PATTERN.test(value)) return { kind: 'invalid' };
  return { kind: 'episode', jobId: value };
}
