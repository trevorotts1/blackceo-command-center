import { cookies, headers } from 'next/headers';
import { Breadcrumb } from '@/components/Breadcrumb';
import RoundtableRoster from '@/components/podcast/RoundtableRoster';
import { PODCAST_SESSION_COOKIE, resolveViewer } from '@/lib/podcast/auth';

export const dynamic = 'force-dynamic';

const JOB_ID_PATTERN = /^pj_[A-Za-z0-9_-]{1,64}$/;

/**
 * /podcast/roundtable: the host's Roundtable roster (F55).
 *
 * Host only, behind the Command Center login. The /podcast layout already
 * shows the token gate to anyone without a session; this page checks the
 * viewer again and never renders for an unknown viewer, and the API route
 * enforces the same check on every call. A guest link never reaches this
 * page: guests use /guest/<token> on the public address.
 *
 * With no query parameter the roster opens the newest roundtable episode.
 * ?job_id=<id> opens one specific episode. Data loads through
 * /api/podcast/roundtable, never through the page.
 */
export default async function RoundtableRosterPage(props: {
  searchParams: Promise<{ job_id?: string | string[] }>;
}) {
  const search = await props.searchParams;
  const rawJobId = Array.isArray(search?.job_id) ? search.job_id[0] : search?.job_id;
  const jobId = typeof rawJobId === 'string' && JOB_ID_PATTERN.test(rawJobId.trim()) ? rawJobId.trim() : null;
  const viewer = resolveViewer(
    await headers(),
    (await cookies()).get(PODCAST_SESSION_COOKIE)?.value ?? null
  );

  return (
    <div>
      <Breadcrumb
        items={[{ label: 'Home', href: '/' }, { label: 'Podcast', href: '/podcast' }, { label: 'Roundtable roster' }]}
      />
      {viewer.kind === 'none' ? (
        <div className="rounded-2xl border border-dashed border-gray-200 bg-gray-50 px-6 py-10 text-center">
          <p className="text-body text-gray-600">
            Sign in to the Command Center to open the roundtable roster.
          </p>
        </div>
      ) : (
        <RoundtableRoster jobId={jobId} viewerKind={viewer.kind} />
      )}
    </div>
  );
}
