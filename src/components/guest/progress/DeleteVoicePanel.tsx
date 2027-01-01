'use client';

/**
 * F35 "Delete my voice" (step 5 and step 6).
 *
 * The guest confirms first. The confirmed request posts to
 * src/app/api/guest/delete-voice/route.ts, which sends the event
 * voice_delete_requested to the engine. The panel then shows a receipt with
 * the time the deletion is due, and "Deleted on <date>" once it is done.
 * Works on a valid link and on an expired link (F35 step 7).
 */

import { useState } from 'react';
import { format } from 'date-fns';
import { parseEngineTime } from '@/lib/podcast/format';
import type { DeleteVoiceReceipt, GuestDeletion } from './types';

function formatWhen(iso: string | null, pattern: string): string {
  const date = parseEngineTime(iso);
  return date ? format(date, pattern) : '';
}

export default function DeleteVoicePanel({
  token,
  deletion,
  onDeletion,
}: {
  /** The private link segment from the page address, sent so an expired link still works. */
  token: string;
  deletion: GuestDeletion;
  onDeletion: (next: GuestDeletion) => void;
}) {
  const [confirming, setConfirming] = useState(false);
  const [sending, setSending] = useState(false);
  const [failed, setFailed] = useState(false);

  const ask = async () => {
    if (sending) return;
    setSending(true);
    setFailed(false);
    try {
      const res = await fetch('/api/guest/delete-voice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });
      if (!res.ok) throw new Error('request refused');
      const receipt = (await res.json()) as DeleteVoiceReceipt;
      setConfirming(false);
      if (receipt.alreadyDeleted) {
        onDeletion({ status: 'deleted', dueAt: receipt.dueAt || null, deletedAt: receipt.deletedAt ?? null });
      } else {
        onDeletion({ status: 'requested', dueAt: receipt.dueAt || null, deletedAt: null });
      }
    } catch {
      setFailed(true);
    } finally {
      setSending(false);
    }
  };

  if (deletion.status === 'deleted') {
    const deletedOn = formatWhen(deletion.deletedAt ?? deletion.dueAt, 'MMMM d, yyyy');
    return (
      <section aria-labelledby="delete-voice-heading" className="rounded-2xl border border-gray-200 p-4">
        <h2 id="delete-voice-heading" className="text-lg font-bold">
          Delete my voice
        </h2>
        <p className="mt-2 text-base text-emerald-800" role="status">
          Deleted on {deletedOn || 'record'}
        </p>
      </section>
    );
  }

  if (deletion.status === 'requested') {
    const due = formatWhen(deletion.dueAt, 'MMM d, yyyy, h:mm a');
    return (
      <section aria-labelledby="delete-voice-heading" className="rounded-2xl border border-gray-200 p-4">
        <h2 id="delete-voice-heading" className="text-lg font-bold">
          Delete my voice
        </h2>
        <p className="mt-2 text-base" role="status">
          We received your request. Your recording is due to be deleted
          {due ? ' by ' + due : ' soon'}.
        </p>
      </section>
    );
  }

  return (
    <section aria-labelledby="delete-voice-heading" className="rounded-2xl border border-gray-200 p-4">
      <h2 id="delete-voice-heading" className="text-lg font-bold">
        Delete my voice
      </h2>
      {!confirming ? (
        <>
          <p className="mt-2 text-base text-gray-700">
            You can ask us to delete your recording at any time. Your published episode stays online.
          </p>
          <button
            type="button"
            onClick={() => setConfirming(true)}
            className="mt-3 inline-flex min-h-[44px] items-center rounded-xl border border-red-300 px-4 text-base font-semibold text-red-700 hover:bg-red-50"
          >
            Delete my voice
          </button>
        </>
      ) : (
        <div>
          <p className="mt-2 text-base font-semibold">Delete your recording now?</p>
          <p className="mt-1 text-base text-gray-700">This cannot be undone.</p>
          <div className="mt-3 flex flex-wrap gap-3">
            <button
              type="button"
              onClick={ask}
              disabled={sending}
              className="inline-flex min-h-[44px] items-center rounded-xl bg-red-700 px-4 text-base font-semibold text-white hover:bg-red-800 disabled:opacity-60"
            >
              {sending ? 'Sending' : 'Yes, delete my voice'}
            </button>
            <button
              type="button"
              onClick={() => {
                setConfirming(false);
                setFailed(false);
              }}
              disabled={sending}
              className="inline-flex min-h-[44px] items-center rounded-xl border border-gray-300 px-4 text-base font-semibold text-gray-800 hover:bg-gray-50 disabled:opacity-60"
            >
              Keep my voice
            </button>
          </div>
          {failed ? (
            <p className="mt-3 text-base text-red-700" role="alert">
              We could not save your request just now. Please try again.
            </p>
          ) : null}
        </div>
      )}
    </section>
  );
}
