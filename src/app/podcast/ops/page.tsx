import Link from 'next/link';
import { Breadcrumb } from '@/components/Breadcrumb';
import PodcastOverview from '@/components/podcast/PodcastOverview';
import RolloutRecord from '@/components/podcast/RolloutRecord';

export const dynamic = 'force-dynamic';

/**
 * /podcast/ops: the operator pipeline overview (design Sections 6 and 9).
 * Same pipeline as the client view plus costs, attempts, errors, and model
 * names, all sourced from the operator serializer at the API boundary.
 * F57 adds the link to the drop-off report and the rollout record panel.
 */
export default function PodcastOpsPage() {
  return (
    <div>
      <Breadcrumb
        items={[
          { label: 'Home', href: '/' },
          { label: 'Podcast', href: '/podcast' },
          { label: 'Ops' },
        ]}
      />
      <PodcastOverview operator />
      <div className="mt-8 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-section text-gray-900">Where guests drop out</h2>
          <p className="text-caption text-gray-500">
            Step counts and time waiting on people, by product and by lead source.
          </p>
        </div>
        <Link
          href="/podcast/dropoff"
          className="rounded-xl border border-gray-200 bg-white px-4 py-2 text-sm font-medium text-gray-700 transition-colors hover:border-brand-300 hover:text-gray-900"
        >
          Open the drop-off report
        </Link>
      </div>
      <RolloutRecord />
    </div>
  );
}
