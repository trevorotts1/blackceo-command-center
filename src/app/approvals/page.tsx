import { headers } from 'next/headers';
import Link from 'next/link';
import { resolveLaunchAccess } from '@/lib/auth/tenant-context';
import { listAttention, type AttentionRow } from '@/lib/attention';
import { listApprovalRequests } from '@/lib/approval-requests';
import { ApprovalCard, approvalChoices } from '@/components/approvals/ApprovalCard';

export const dynamic = 'force-dynamic';

const SOURCE_LABEL: Record<AttentionRow['source'], string> = {
  approval: 'Approval',
  question: 'Question',
  campaign: 'Campaign',
  social: 'Social post',
  launch: 'Launch step',
  blocked: 'Paused card',
};

/** The four-part text as the page shows it: paragraphs, never markup. */
function AttentionCard({ item }: { item: AttentionRow }) {
  const [happened, why, ...rest] = item.text.trim().split('\n\n');
  return (
    <section
      className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm"
      data-testid="attention-row"
      data-source={item.source}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h2 className="text-lg font-semibold text-gray-900">
          <Link href={item.link} className="hover:underline">{item.title}</Link>
        </h2>
        <span className="rounded-full bg-amber-50 px-3 py-1 text-xs font-medium text-amber-900">
          {SOURCE_LABEL[item.source]} · {item.code}
        </span>
      </div>
      <p className="mt-2 text-gray-700 whitespace-pre-wrap">{happened}</p>
      {why ? <p className="mt-1 text-gray-700 whitespace-pre-wrap">{why}</p> : null}
      {rest.length > 0 ? (
        <div className="mt-3 rounded-lg bg-gray-50 border border-gray-200 p-3 text-sm text-gray-800 whitespace-pre-wrap">
          {rest.join('\n\n')}
        </div>
      ) : null}
      <div className="mt-4 flex flex-wrap gap-3">
        {item.actions.map((action) => (
          <Link
            key={action.href + action.label}
            href={action.href}
            className="rounded-xl bg-green-600 hover:bg-green-700 text-white text-base font-semibold py-2 px-4"
          >
            {action.label}
          </Link>
        ))}
      </div>
    </section>
  );
}

/**
 * /approvals — everything your assistant is waiting on you for. The top is
 * E7's one list (approvals, questions, campaigns, social posts, launch steps);
 * below it, every approval request in full, including decided ones.
 */
export default async function ApprovalsPage() {
  const headerList = await headers();
  let attention;
  let items;
  try {
    const ctx = await resolveLaunchAccess({ headers: headerList as unknown as Headers });
    attention = listAttention({ tenantId: ctx.tenantId, companyId: ctx.companyId, sharedHost: ctx.sharedHost });
    items = listApprovalRequests(ctx.tenantId, 'all', 100);
  } catch {
    return (
      <div className="mx-auto max-w-3xl px-4 py-16">
        <h1 className="text-xl font-semibold text-gray-900">Approvals — Waiting on you</h1>
        <p className="mt-2 text-gray-600">Sign in with your account to see what is waiting for you.</p>
      </div>
    );
  }
  const earlier = items.filter((i) => i.status !== 'pending');
  // U31 — a pending approval that carries choices is a decision (R42): show it
  // in full on this page, with its pictures and buttons, instead of a plain
  // "waiting" row that only links away.
  const decisions = items.filter((i) => i.status === 'pending' && approvalChoices(i).length > 0);
  const decisionKeys = new Set(decisions.map((i) => `approval:${i.request_id}`));
  const attentionItems = attention.items.filter((row) => !decisionKeys.has(row.key));
  return (
    <div className="mx-auto max-w-3xl px-4 py-8 space-y-6">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-gray-900">Approvals — Waiting on you</h1>
        <Link href="/" className="text-sm text-brand-700 underline">Back to dashboard</Link>
      </div>
      {attentionItems.length === 0 && decisions.length === 0 ? (
        <p className="rounded-xl bg-gray-50 border border-gray-200 p-6 text-gray-700" data-testid="attention-empty">
          Nothing is waiting for you right now.
        </p>
      ) : (
        <>
          {decisions.length > 0 ? (
            <div className="space-y-4" data-testid="approval-decisions">
              {decisions.map((i) => <ApprovalCard key={i.request_id} item={i} />)}
            </div>
          ) : null}
          {attentionItems.length > 0 ? (
            <div className="space-y-4" data-testid="attention-list" data-count={attentionItems.length}>
              {attentionItems.map((item) => <AttentionCard key={item.key} item={item} />)}
            </div>
          ) : null}
        </>
      )}
      {earlier.length > 0 ? (
        <>
          <h2 className="pt-4 text-lg font-semibold text-gray-700">Earlier approvals</h2>
          {earlier.map((i) => <ApprovalCard key={i.request_id} item={i} />)}
        </>
      ) : null}
    </div>
  );
}
