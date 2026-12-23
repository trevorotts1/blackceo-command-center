import type { Metadata } from 'next';
import FunnelStudioFramePage from '@/components/funnel-studio-frame/FunnelStudioFramePage';
import { FUNNEL_MENU_LABEL } from '@/lib/funnel-surfaces';

export const dynamic = 'force-dynamic';

// F118-A2: the phone's top-page pass is a form post, so the browser must name
// who sent it; the page keeps the strict-origin-when-cross-origin referrer.
export const metadata: Metadata = {
  title: `${FUNNEL_MENU_LABEL} | Command Center`,
  referrer: 'strict-origin-when-cross-origin',
};

export default function FunnelStudioPage() {
  return <FunnelStudioFramePage />;
}
