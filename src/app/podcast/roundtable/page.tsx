import Link from 'next/link';
import { cookies, headers } from 'next/headers';
import { Breadcrumb } from '@/components/Breadcrumb';
import RoundtableRoster from '@/components/podcast/RoundtableRoster';
import { PODCAST_SESSION_COOKIE, resolveViewer } from '@/lib/podcast/auth';
import { resolveRoundtableJobParam } from './job-param';

export const dynamic = 'force-dynamic';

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
 * ?job_id=<id> opens one specific episode; a malformed id shows a not-found
 * state instead of the newest episode. Data loads through
 * /api/podcast/roundtable, never through the page.
 */
export default async function RoundtableRosterPage(props: {
  searchParams: Promise<{ job_id?: string | string[] }>;
}) {
  const search = await props.searchParams;
  const jobParam = resolveRoundtableJobParam(search?.job_id);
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
      ) : jobParam.kind === 'invalid' ? (
        <div className="rounded-2xl border border-dashed border-gray-200 bg-gray-50 px-6 py-10 text-center">
          <h1 className="text-section text-gray-900">Roundtable episode not found</h1>
          <p className="mt-2 text-body text-gray-600">
            This link does not name a valid episode, so no roster is shown and nothing was changed.
          </p>
          <Link
            href="/podcast/roundtable"
            className="mt-4 inline-flex items-center rounded-xl border border-gray-200 bg-white px-4 py-2 text-sm font-medium text-gray-700 transition-colors hover:border-brand-300 hover:text-gray-900"
          >
            Open the newest Roundtable roster
          </Link>
        </div>
      ) : (
        <RoundtableRoster
          jobId={jobParam.kind === 'episode' ? jobParam.jobId : null}
          viewerKind={viewer.kind}
        />
      )}
    </div>
  );
}
