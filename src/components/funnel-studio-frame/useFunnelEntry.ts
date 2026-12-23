'use client';

/**
 * F118: the menu entry shared by Command Center's two menus. On a paired box the
 * entry always shows, campaign or not; on an unpaired one it stays exactly as
 * F54 left it (only where a funnel run exists). Label, address and the campaign
 * rule still come from funnel-surfaces.ts through F54's hook.
 */
import { useEffect, useState } from 'react';
import { useFunnelEntry as useCampaignEntry } from '@/components/funnel-runs/useFunnelEntry';
import { funnelStudioEntryShows } from './protocol';

export function useFunnelEntry(): { show: boolean; href: string; label: string } {
  const campaign = useCampaignEntry();
  const [paired, setPaired] = useState(false);

  useEffect(() => {
    let left = false;
    fetch('/api/funnel-studio/pair', {
      cache: 'no-store',
      credentials: 'same-origin',
      headers: { accept: 'application/json' },
    })
      .then(async (res) => (res.ok ? await res.json().catch(() => null) : null))
      .then((body: { connected?: unknown } | null) => {
        if (!left) setPaired(body?.connected === true);
      })
      .catch(() => {
        if (!left) setPaired(false);
      });
    return () => {
      left = true;
    };
  }, []);

  return {
    show: funnelStudioEntryShows(paired, campaign.show),
    href: campaign.href,
    label: campaign.label,
  };
}
