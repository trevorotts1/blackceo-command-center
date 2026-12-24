import type { Metadata } from 'next';
import { headers } from 'next/headers';
import Link from 'next/link';
import { CLOSED_WORDS } from '@/components/funnel-runs/records';
import { FUNNEL_RUNS_LABEL, funnelOpenPath } from '@/lib/funnel-surfaces';
import { listCampaignsFor } from './_lib/server';

export const dynamic = 'force-dynamic';
export const metadata: Metadata = { title: `${FUNNEL_RUNS_LABEL} | Command Center` };

/** The client's campaigns, each with the Open address from funnel-surfaces.ts. */
export default async function FunnelRunsPage() {
  const answer = await listCampaignsFor(new Headers(await headers()));
  return (
    <main className="mx-auto max-w-4xl space-y-6 px-4 py-8 text-base text-gray-900">
      <h1 className="text-3xl font-bold">{FUNNEL_RUNS_LABEL}</h1>
      {'problem' in answer ? (
        <div role="alert">
          <h2 className="text-xl font-semibold">{CLOSED_WORDS[answer.problem].title}</h2>
          <p className="mt-2 text-gray-700">{CLOSED_WORDS[answer.problem].says}</p>
        </div>
      ) : (
        <>
          <p><strong>Client:</strong> {answer.client}</p>
          {answer.campaigns.length === 0 ? (
            <p className="text-gray-700">No campaigns yet. Ask your agent to start one, and it will show here.</p>
          ) : (
            <ul className="space-y-4">
              {answer.campaigns.map((campaign) => (
                <li key={campaign.runId} className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm">
                  <h2 className="text-xl font-semibold">{campaign.name}</h2>
                  {campaign.goal ? <p className="mt-1 text-gray-700">Goal: {campaign.goal}</p> : null}
                  <Link
                    href={funnelOpenPath(campaign.runId)}
                    className="mt-3 inline-block rounded-xl border-2 border-brand-700 px-4 py-2 font-semibold text-brand-800 hover:bg-brand-50 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand-700"
                  >
                    Open<span className="sr-only"> {campaign.name}</span>
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </main>
  );
}
