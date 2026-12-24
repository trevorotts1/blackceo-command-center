/**
 * funnel-surfaces.ts (F52) — the plug the cloud app uses (connection point 8).
 *
 * Phase one shipped the phase-one values. F118 sets phase two's: the app is on
 * when this box is paired with it (F117), "open my campaign" leads to the frame
 * page with the run in `campaign`, and the menu entry is "Funnel Studio". Until
 * the app is on, both lead to phase one's own campaign view, under its own name. F54
 * reads this file for its menu entry and its Open button; the read route returns
 * `app` and `open_path` from here. No other file writes these values.
 */

/** Phase one's static read-route value; the live on-state is "paired" (F117, F118). */
export const FUNNEL_APP_TURNED_ON = false;

/** The menu entry's address: Command Center's frame page (F118). */
export const FUNNEL_OPEN_PATH_PREFIX = '/funnel-studio';

/** Phase one's campaign view, its address and its name: what a box without the app keeps. */
export const FUNNEL_RUNS_PATH = '/funnel-runs';
export const FUNNEL_RUNS_LABEL = 'Funnel performance';

/** The menu entry's label. */
export const FUNNEL_MENU_LABEL = 'Funnel Studio';

/** The one value F54's menu entry reads for when it shows: only where a funnel run exists. */
export const FUNNEL_MENU_SHOW_RULE = 'where a funnel run exists';

/** Where "open my campaign" leads for one run: the frame page with the run in hand. */
export function funnelOpenPath(runId: string): string {
  return `${FUNNEL_OPEN_PATH_PREFIX}?campaign=${encodeURIComponent(runId)}`;
}
