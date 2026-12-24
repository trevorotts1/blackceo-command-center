import type { Metadata } from 'next';
import { FunnelRunView } from '@/components/funnel-runs/FunnelRunView';
import { FUNNEL_RUNS_LABEL } from '@/lib/funnel-surfaces';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: `${FUNNEL_RUNS_LABEL} | Command Center` };

/** One campaign. The view reads and checks everything itself; the key starts it afresh for another run. */
export default async function FunnelRunPage({ params }: { params: Promise<{ id: string }> }) {
  const runId = decodeURIComponent((await params).id);
  return <FunnelRunView key={runId} runId={runId} />;
}
