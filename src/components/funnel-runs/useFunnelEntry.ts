'use client';

/**
 * The one menu entry for the campaign view, shared by both menus. Its label, its
 * address and the rule for when it shows are the values in funnel-surfaces.ts.
 * Fails closed like nav-gating.ts: hidden while asking, on an error, for a caller
 * who may not see funnel runs, and for a rule this code does not know. The menu is
 * never the access check; the view and the routes check on every request.
 */
import { useEffect, useState } from 'react';
import { funnelRunExists } from '@/app/funnel-runs/actions';
import { FUNNEL_MENU_LABEL, FUNNEL_MENU_SHOW_RULE, FUNNEL_OPEN_PATH_PREFIX } from '@/lib/funnel-surfaces';

export function funnelEntryShows(rule: string, runExists: boolean): boolean {
  return rule === 'where a funnel run exists' && runExists;
}

export function useFunnelEntry(): { show: boolean; href: string; label: string } {
  const [runExists, setRunExists] = useState(false);
  useEffect(() => {
    let left = false;
    funnelRunExists().then((exists) => { if (!left) setRunExists(exists); }, () => undefined);
    return () => { left = true; };
  }, []);
  return {
    show: funnelEntryShows(FUNNEL_MENU_SHOW_RULE, runExists),
    href: FUNNEL_OPEN_PATH_PREFIX,
    label: FUNNEL_MENU_LABEL,
  };
}
