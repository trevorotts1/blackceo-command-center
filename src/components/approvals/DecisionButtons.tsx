'use client';

import { useState, useTransition } from 'react';
import { submitApprovalDecision } from '@/app/approvals/actions';
import type { ApprovalChoice } from '@/app/api/approval-requests/route';

type Decision = 'approve' | 'request_changes';

/**
 * The owner's answer to one approval request (R42).
 *
 * A plain request keeps its Approve / Request changes buttons. A decision
 * carrying `choices` shows one button per choice — picture, label and the
 * recommended tag — and clicking a choice records its key through the
 * approvals decision door (`submitApprovalDecision`), so the first click wins
 * the same way an Approve does.
 */
export function DecisionButtons({ requestId, choices = [] }: { requestId: string; choices?: ApprovalChoice[] }) {
  const [note, setNote] = useState('');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();

  const send = (decision: Decision) =>
    start(async () => {
      const r = await submitApprovalDecision(requestId, decision, note);
      setMessage(r.ok
        ? { ok: true, text: decision === 'approve' ? 'Approved. Your assistant can go ahead.' : 'Sent. Your assistant will make the changes.' }
        : { ok: false, text: r.error ?? 'That did not go through.' });
    });

  const choose = (choice: ApprovalChoice) =>
    start(async () => {
      const r = await submitApprovalDecision(requestId, 'approve', choice.key);
      setMessage(r.ok
        ? { ok: true, text: `Your answer: ${choice.key}.` }
        : { ok: false, text: r.error ?? 'That did not go through.' });
    });

  if (choices.length > 0) {
    return (
      <div className="mt-6 space-y-3" data-testid="decision-choices">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          {choices.map((choice) => (
            <button
              key={choice.key}
              type="button"
              disabled={pending}
              onClick={() => choose(choice)}
              data-testid={`decision-choice-${choice.key}`}
              data-recommended={choice.recommended ? 'true' : undefined}
              className={`flex flex-col items-center gap-2 rounded-xl border-2 p-4 text-center disabled:opacity-60 ${
                choice.recommended
                  ? 'border-green-600 bg-green-50 hover:bg-green-100'
                  : 'border-gray-300 bg-white hover:bg-gray-50'
              }`}
            >
              {choice.image ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={choice.image} alt={choice.label} className="w-full max-h-40 rounded-lg border border-gray-200 object-cover" />
              ) : null}
              <span className="text-base font-semibold text-gray-900">{choice.label}</span>
              {choice.recommended ? (
                <span className="rounded-full bg-green-100 px-2 py-0.5 text-xs font-semibold text-green-800">Recommended</span>
              ) : null}
            </button>
          ))}
        </div>
        {message ? (
          <p role="status" className={message.ok ? 'text-green-700 font-medium' : 'text-red-700 font-medium'}>{message.text}</p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="mt-6 space-y-3">
      <label className="block text-sm font-medium text-gray-700" htmlFor={`note-${requestId}`}>
        Anything you want changed? (optional for Approve)
      </label>
      <textarea
        id={`note-${requestId}`}
        value={note}
        onChange={(e) => setNote(e.target.value)}
        maxLength={2000}
        rows={3}
        className="w-full rounded-lg border border-gray-300 p-3 text-base"
        placeholder="For example: move Tuesday's post to Wednesday."
      />
      <div className="flex flex-col sm:flex-row gap-3">
        <button
          type="button"
          disabled={pending}
          onClick={() => send('approve')}
          className="flex-1 rounded-xl bg-green-600 hover:bg-green-700 disabled:opacity-60 text-white text-lg font-semibold py-4 px-6"
        >
          Approve
        </button>
        <button
          type="button"
          disabled={pending}
          onClick={() => send('request_changes')}
          className="flex-1 rounded-xl bg-white border-2 border-gray-300 hover:bg-gray-50 disabled:opacity-60 text-gray-800 text-lg font-semibold py-4 px-6"
        >
          Request changes
        </button>
      </div>
      {message ? (
        <p role="status" className={message.ok ? 'text-green-700 font-medium' : 'text-red-700 font-medium'}>{message.text}</p>
      ) : null}
    </div>
  );
}
