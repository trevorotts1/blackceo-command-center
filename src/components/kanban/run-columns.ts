/**
 * run-columns.ts - the seven columns the one card of a Drama Studio run moves through.
 *
 * No 'use client' and no database import on purpose: the board (MissionQueue) and the server
 * (src/lib/ad-campaigns.ts) read the same list from here.
 */
export const RUN_COLUMNS = [
  { slug: 'questions', title: 'Questions' },
  { slug: 'story', title: 'Story' },
  { slug: 'sound', title: 'Sound' },
  { slug: 'pictures', title: 'Pictures' },
  { slug: 'video', title: 'Video' },
  { slug: 'editing', title: 'Editing' },
  { slug: 'delivered', title: 'Delivered' },
] as const;

/** Where a column stands in the row of seven, or -1 when it is not one of them. */
export function runColumnIndex(slug: unknown): number {
  return RUN_COLUMNS.findIndex((column) => column.slug === slug);
}

/** `stage_slug` travels on every task row (SELECT t.*) and is not in the Task type. */
export function runColumnOf(task: object): string | null {
  const { source, stage_slug: slug } = task as { source?: unknown; stage_slug?: unknown };
  return source === 'ad-campaign' && runColumnIndex(slug) >= 0 ? (slug as string) : null;
}
