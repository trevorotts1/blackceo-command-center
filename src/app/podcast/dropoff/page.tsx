import { headers } from 'next/headers';
import { ShieldAlert } from 'lucide-react';
import { Breadcrumb } from '@/components/Breadcrumb';
import DropoffReport from './DropoffReport';
import { isOperatorRequest } from '@/lib/podcast/auth';

export const dynamic = 'force-dynamic';

/**
 * /podcast/dropoff: F57 where guests drop out. Operators only, with the same
 * fail-closed gate as the /podcast/ops subtree: a client dashboard token
 * never unlocks this report. Entry is the link on the operator page; exit is
 * the breadcrumb back to Ops, Podcast and Home. When the operator session
 * expires the API answers 401, and the report keeps its last good view with
 * Retry until it reads again. The API route repeats the operator check.
 */
export default async function PodcastDropoffPage() {
  const { operator } = isOperatorRequest(await headers());
  if (!operator) {
    return (
      <div className="flex min-h-[60vh] items-center justify-center px-4">
        <div className="w-full max-w-md rounded-2xl border border-gray-200 bg-white p-8 text-center shadow-card">
          <span className="mx-auto flex h-12 w-12 items-center justify-center rounded-full bg-gray-100">
            <ShieldAlert className="h-6 w-6 text-gray-400" aria-hidden="true" />
          </span>
          <h1 className="mt-4 text-card-title text-gray-900">Access unavailable</h1>
        </div>
      </div>
    );
  }

  return (
    <div>
      <Breadcrumb
        items={[
          { label: 'Home', href: '/' },
          { label: 'Podcast', href: '/podcast' },
          { label: 'Ops', href: '/podcast/ops' },
          { label: 'Drop-off' },
        ]}
      />
      <div className="mb-6">
        <h1 className="text-page-title text-gray-900">Where guests drop out</h1>
        <p className="text-caption text-gray-500">
          Step by step through the guest journey, by product and by lead source.
        </p>
      </div>
      <DropoffReport />
    </div>
  );
}
