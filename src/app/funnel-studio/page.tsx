import type { Metadata } from 'next';
import { redirect } from 'next/navigation';
import FunnelStudioFramePage from '@/components/funnel-studio-frame/FunnelStudioFramePage';
import { safeCampaignId } from '@/components/funnel-studio-frame/protocol';
import { loadFunnelStudioPairing } from '@/lib/funnel-studio-pair';
import { FUNNEL_MENU_LABEL, FUNNEL_RUNS_PATH } from '@/lib/funnel-surfaces';

export const dynamic = 'force-dynamic';

// F118-A2: the phone's top-page pass is a form post, so the browser must name
// who sent it; the page keeps the strict-origin-when-cross-origin referrer.
export const metadata: Metadata = {
  title: `${FUNNEL_MENU_LABEL} | Command Center`,
  referrer: 'strict-origin-when-cross-origin',
};

/** A box that is not connected to the app has only phase one's campaign view, so every link lands there. */
export default async function FunnelStudioPage({ searchParams }: { searchParams: Promise<{ campaign?: string | string[] }> }) {
  if (!loadFunnelStudioPairing()) {
    const { campaign } = await searchParams;
    const runId = safeCampaignId(typeof campaign === 'string' ? campaign : null);
    redirect(runId ? `${FUNNEL_RUNS_PATH}/${encodeURIComponent(runId)}` : FUNNEL_RUNS_PATH);
  }
  return <FunnelStudioFramePage />;
}
