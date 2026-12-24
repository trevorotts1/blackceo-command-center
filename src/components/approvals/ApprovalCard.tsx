import Link from 'next/link';
import { formatCap, planAnswersLines, type ApprovalRequest } from '@/lib/approval-requests';
import type { ApprovalChoice } from '@/app/api/approval-requests/route';
import { ApprovalPreview } from './ApprovalPreview';
import { DecisionButtons } from './DecisionButtons';
import {
  decideMirroredApprovalFromHeaders,
  isMirroredApprovalRequest,
  mirrorStatusLabel,
} from '@/lib/funnel-approval-mirror';

const STATUS_LABEL: Record<ApprovalRequest['status'], string> = {
  pending: 'Waiting for you',
  approved: 'Approved',
  changes_requested: 'Changes requested',
  expired: 'Expired',
};

/**
 * The decision's choice list (R42/U31): a top-level `choices` list when the
 * API lifted it, or the same list stored inside `preview` (how the detail page
 * reads the request). Empty for a plain yes-or-changes approval.
 */
export function approvalChoices(item: ApprovalRequest): ApprovalChoice[] {
  const direct = (item as unknown as { choices?: unknown }).choices;
  const nested = (item.preview as unknown as { choices?: unknown } | undefined)?.choices;
  const list = Array.isArray(direct) ? direct : Array.isArray(nested) ? nested : [];
  return list as ApprovalChoice[];
}

export function ApprovalCard({ item, detail }: { item: ApprovalRequest; detail?: boolean }) {
  const budget = formatCap(item.cap_minor, item.currency);
  const mirrored = isMirroredApprovalRequest(item);
  const choices = approvalChoices(item);
  const isDecision = choices.length > 0;
  const statusLabel = mirrored
    ? mirrorStatusLabel(item.status)
    : isDecision && item.status === 'pending' ? 'Needs you' : STATUS_LABEL[item.status];

  async function decideMirrored(formData: FormData): Promise<void> {
    'use server';
    const requestId = String(formData.get('request_id') ?? '');
    const decision = String(formData.get('decision') ?? '');
    const { headers } = await import('next/headers');
    const { revalidatePath } = await import('next/cache');
    const headerList = await headers();
    await decideMirroredApprovalFromHeaders(headerList as unknown as Headers, requestId, decision);
    revalidatePath('/approvals');
    if (requestId) revalidatePath(`/approvals/${requestId}`);
  }

  return (
    <section
      className="rounded-2xl border border-gray-200 bg-white p-5 shadow-sm"
      data-testid="approval-card"
      data-mirrored={mirrored ? 'true' : undefined}
    >
      <div className="flex flex-wrap items-start justify-between gap-2">
        <h2 className="text-lg font-semibold text-gray-900">
          {detail ? item.title : <Link href={item.path} className="hover:underline">{item.title}</Link>}
        </h2>
        <span className="rounded-full bg-gray-100 px-3 py-1 text-xs font-medium text-gray-700" data-testid="approval-status">{statusLabel}</span>
      </div>
      {budget ? (
        <p className="mt-3 rounded-lg bg-emerald-50 border border-emerald-200 p-3 text-base font-semibold text-emerald-900" data-testid="approval-budget">
          Spending limit: {budget}
        </p>
      ) : null}
      <p className="mt-2 text-gray-700 whitespace-pre-wrap">{item.summary}</p>
      {item.plan_answers ? (
        <div className="mt-3 rounded-lg bg-sky-50 border border-sky-200 p-3 text-base text-sky-900" data-testid="approval-plan-answers">
          {planAnswersLines(item.plan_answers).map((line) => <p key={line}>{line}</p>)}
        </div>
      ) : null}
      <ApprovalPreview preview={item.preview} />
      {mirrored ? (
        item.status === 'pending' ? (
          <>
            {item.decision_note ? (
              <p role="status" data-testid="mirror-note" className="mt-4 rounded-lg bg-amber-50 border border-amber-200 p-3 text-sm text-amber-900">
                {item.decision_note}
              </p>
            ) : null}
            <form action={decideMirrored} className="mt-6 space-y-3" data-testid="mirror-decision-form">
              <input type="hidden" name="request_id" value={item.request_id} />
              <p className="text-sm text-gray-600">Your answer goes to Funnel Studio once. This row changes only after Funnel Studio confirms.</p>
              <div className="flex flex-col sm:flex-row gap-3">
                <button
                  type="submit"
                  name="decision"
                  value="approve"
                  className="flex-1 rounded-xl bg-green-600 hover:bg-green-700 text-white text-lg font-semibold py-4 px-6 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-green-300"
                >
                  Approve
                </button>
                <button
                  type="submit"
                  name="decision"
                  value="decline"
                  className="flex-1 rounded-xl bg-white border-2 border-gray-300 hover:bg-gray-50 text-gray-800 text-lg font-semibold py-4 px-6 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gray-300"
                >
                  Decline
                </button>
              </div>
            </form>
          </>
        ) : null
      ) : (
        <>
          {isDecision ? (
            item.status === 'pending' ? (
              <DecisionButtons requestId={item.request_id} choices={choices} />
            ) : (
              <div className="mt-4 space-y-3" data-testid="approval-choice-answer">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  {choices.map((choice) => (
                    <div
                      key={choice.key}
                      className="flex flex-col items-center gap-2 rounded-xl border border-gray-200 p-4 text-center"
                      data-testid={`approval-choice-${choice.key}`}
                      data-recommended={choice.recommended ? 'true' : undefined}
                    >
                      {choice.image ? (
                        // eslint-disable-next-line @next/next/no-img-element
                        <img src={choice.image} alt={choice.label} className="w-full max-h-40 rounded-lg border border-gray-200 object-cover" />
                      ) : null}
                      <span className="text-base font-semibold text-gray-900">{choice.label}</span>
                      {choice.recommended ? (
                        <span className="rounded-full bg-green-100 px-2 py-0.5 text-xs font-semibold text-green-800">Recommended</span>
                      ) : null}
                    </div>
                  ))}
                </div>
                {item.decision_note ? (
                  <p role="status" className="font-medium text-gray-800" data-testid="approval-answered">
                    Already answered: {item.decision_note}.
                  </p>
                ) : null}
              </div>
            )
          ) : (
            item.status === 'pending' ? <DecisionButtons requestId={item.request_id} /> : null
          )}
          {!isDecision && item.status === 'changes_requested' && item.decision_note ? (
            <p className="mt-4 rounded-lg bg-amber-50 border border-amber-200 p-3 text-sm text-amber-900">Your note: {item.decision_note}</p>
          ) : null}
          {item.status === 'pending' ? (
            <p className="mt-3 text-xs text-gray-500">Answer by {new Date(item.expires_at).toLocaleString()}.</p>
          ) : null}
        </>
      )}
    </section>
  );
}
