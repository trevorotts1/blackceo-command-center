/**
 * funnel-surfaces.ts (F52) — the plug the cloud app uses (connection point 8).
 *
 * Phase one ships the phase-one values: the app is off, "open my campaign" leads
 * to the campaign view inside Command Center (`/funnel-runs/<id>`), and the menu
 * entry shows only where a funnel run exists. Phase two sets `FUNNEL_APP_TURNED_ON`
 * when the box has been paired with the cloud app.
 *
 * F54 reads this file for its menu entry and its Open button; the read route
 * returns `app` and `open_path` from here. No other file writes these values.
 */

/** Whether the app is on for this box. Phase one: false. */
export const FUNNEL_APP_TURNED_ON = false;

/** The prefix "open my campaign" leads to in phase one: `/funnel-runs/<run id>`. */
export const FUNNEL_OPEN_PATH_PREFIX = '/funnel-runs';

/** The menu entry's label. */
export const FUNNEL_MENU_LABEL = 'Funnel performance';

/** The one value F54's menu entry reads for when it shows: only where a funnel run exists. */
export const FUNNEL_MENU_SHOW_RULE = 'where a funnel run exists';

/** Where "open my campaign" leads for one run. */
export function funnelOpenPath(runId: string): string {
  return `${FUNNEL_OPEN_PATH_PREFIX}/${runId}`;
}
