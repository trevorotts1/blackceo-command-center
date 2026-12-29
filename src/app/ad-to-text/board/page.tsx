import { headers } from 'next/headers';
import { notFound } from 'next/navigation';
import { resolveTenantContext } from '@/lib/auth/tenant-context';
import { isAdToTextOwner, type OwnerAccessProfile } from '@/lib/ad-to-text/owner-access';
import { boundOrigin, profile, setup, type Campaign } from '@/lib/ad-to-text/store';
import { adToTextBoardIds, proof } from '@/lib/ad-to-text/board';
import { heldNotice } from '@/lib/ad-to-text/receiver';
import { notCheckedNote } from '@/components/ad-to-text/api';
import { AD_TO_TEXT_BOARD_SOURCE } from '@/lib/board-sources';
import { BoardRefresh } from './BoardRefresh';

export const dynamic = 'force-dynamic';

async function privateProfile() {
  if (process.env.AD_TO_TEXT_ISOLATED_HOST !== '1' || process.env.AD_TO_TEXT_PILOT_ONLY !== '1' ||
      process.env.AD_TO_TEXT_ENABLED !== '1') notFound();
  try {
    const who = await resolveTenantContext({headers: new Headers(await headers())});
    const p = profile(who.companyId);
    boundOrigin(p, who);
    if (p.pilotOnly && isAdToTextOwner(who, p as OwnerAccessProfile, who.host)) return p;
  } catch { /* hide unavailable or unverified installations */ }
  notFound();
}

type Card = {title: string; status: string};
export default async function PilotBoard() {
  const p = await privateProfile();
  const db = setup();
  const campaigns = db.prepare(
    'SELECT c.id, c.revision, c.prefix, c.status, c.live FROM ats_campaign c ' +
    'JOIN workspaces w ON w.id=c.workspace AND w.company_id=c.company AND w.archived_at IS NULL ' +
    'WHERE c.company=? AND c.location=? AND c.workspace=? ORDER BY c.updated DESC'
  ).all(p.companyId, p.locationId, p.workspaceId) as Pick<Campaign,'id'|'revision'|'prefix'|'status'|'live'>[];
  const tasks = db.prepare(
    'SELECT title,status FROM tasks WHERE workspace_id=? AND campaign_id=? AND parent_task_id=? ' +
    'AND source=? AND archived_at IS NULL ORDER BY created_at, id'
  );
  const held = heldNotice(db, p);
  return <main className="min-h-screen bg-slate-50 text-slate-950 px-5 py-10 sm:py-16">
    <div className="mx-auto max-w-4xl">
      <p className="font-semibold text-emerald-800">{p.companyName} · Marketing</p>
      <header className="mt-3 mb-8 flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-4xl font-bold tracking-tight">Ad to Text</h1>
        <a className="font-semibold text-emerald-800 underline underline-offset-4 py-3" href="/approvals">Review approvals</a>
        <a className="rounded-xl bg-emerald-800 text-white px-5 py-3 font-semibold" href="/ad-to-text">Open mini app</a>
      </header>
      <BoardRefresh intervalMs={campaigns.every(c => c.status === 'Draft' || ['Verified','Paused','Needs attention'].includes(c.status)) ? 30000 : 4000} />
      {held && <p className="mb-5 rounded-xl bg-amber-50 p-4 text-amber-950" role="alert">{held}</p>}
      {process.env.AD_TO_TEXT_STOP_BUILDS === '1' && <p className="mb-5 rounded-xl bg-amber-50 p-4 text-amber-950">Private pilot · Campaign builds are paused.</p>}
      {!campaigns.length && <p>Open the mini app to begin your first campaign.</p>}
      {campaigns.map(c => {
        const {groupId,parentId} = adToTextBoardIds(p.companyId,c.id,c.revision);
        const cards = tasks.all(p.workspaceId,groupId,parentId,AD_TO_TEXT_BOARD_SOURCE) as Card[];
        const {notChecked,lastChecked} = proof(db,c.live);
        return <section key={c.id} className="mb-4 rounded-2xl border border-slate-200 bg-white p-6">
          <p className="text-sm text-slate-600">{notChecked ? 'Not checked' : c.status} · Revision {c.revision}</p>
          <h2 className="mt-1 text-xl font-semibold">Priority Code {c.prefix}</h2>
          {notChecked && <p className="mt-3 rounded-xl bg-amber-50 p-4 text-amber-950">{notCheckedNote(lastChecked)}</p>}
          {cards.length > 0 && <ul className="mt-5 divide-y divide-slate-200">
            {cards.map((card,i) => <li className="flex flex-wrap justify-between gap-2 py-3" key={i}>
              <span>{card.title}</span><span className="text-slate-600">{card.status.replaceAll('_',' ')}</span>
            </li>)}
          </ul>}
          <a className="mt-5 inline-block py-2 font-semibold text-emerald-800 underline underline-offset-4"
            href={'/ad-to-text?campaignId=' + encodeURIComponent(c.id)}>
            {c.status === 'Draft' ? 'Continue draft' : 'Open campaign'}
          </a>
        </section>;
      })}
    </div>
  </main>;
}
