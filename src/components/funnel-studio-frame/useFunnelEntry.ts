'use client';

/**
 * F118: the menu entry shared by Command Center's two menus. On a paired box whose
 * app answers, the Funnel Studio entry always shows, campaign or not. Otherwise it
 * is phase one's own entry (only where a funnel run exists), to phase one's view.
 */
import { useEffect, useState } from 'react';
import { useFunnelEntry as useCampaignEntry } from '@/components/funnel-runs/useFunnelEntry';
import { FUNNEL_MENU_LABEL, FUNNEL_OPEN_PATH_PREFIX } from '@/lib/funnel-surfaces';
import { funnelStudioEntryShows } from './protocol';

export function useFunnelEntry(): { show: boolean; href: string; label: string } {
  const campaign = useCampaignEntry();
  const [studio, setStudio] = useState(false);

  useEffect(() => {
    let left = false;
    fetch('/api/funnel-studio/pair', {
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    })
      .then(async (res) => (res.ok ? await res.json().catch(() => null) : null))
      .then((body: { connected?: unknown; app_ready?: unknown } | null) => {
        if (!left) setStudio(body?.connected === true && body.app_ready === true);
      })
      .catch(() => {
        if (!left) setStudio(false);
      });
    return () => {
      left = true;
    };
  }, []);

  return {
    show: funnelStudioEntryShows(studio, campaign.show),
    href: studio ? FUNNEL_OPEN_PATH_PREFIX : campaign.href,
    label: studio ? FUNNEL_MENU_LABEL : campaign.label,
  };
}
