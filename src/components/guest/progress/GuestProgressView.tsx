'use client';

/**
 * F35 receipt and progress screen for one invited guest.
 *
 * Shows "Your part is finished." once the answers and a usable recording are
 * saved, the four steps mapped from the engine stage words, the share area
 * when the episode is live, "Delete my voice", and "Get help". No costs, no
 * errors and no other guest's contact details appear anywhere in this view.
 *
 * The screen refreshes itself from GET /api/guest/progress while the tab is
 * visible; a refresh is best effort and never draws an error on the page.
 *
 * Continue my interview goes through /api/guest/progress?continue=interview,
 * which opens the guest's own live interview invitation for this episode and
 * re-binds a progress-link session to it, so the receipt never loops back to
 * itself.
 *
 * Share items belong to the episode in this guest's link: they are frozen
 * from the first live render and a poll only merges progress and deletion.
 */

import { useCallback, useEffect, useState } from 'react';
import DeleteVoicePanel from './DeleteVoicePanel';
import ShareKit from './ShareKit';
import type { GuestDeletion, GuestProgress, GuestProgressStep, GuestShareFields } from './types';

const POLL_MS = 20000;

/** Poll updates may move the deletion forward; they never erase a fresh receipt. */
function mergeDeletion(current: GuestDeletion, incoming: GuestDeletion): GuestDeletion {
  if (incoming.status === 'deleted') return incoming;
  if (current.status === 'requested' && incoming.status === 'none') return current;
  if (incoming.status === 'requested' && !incoming.dueAt) return current;
  return incoming;
}

function shareHasItems(share: GuestShareFields): boolean {
  return Boolean(share.listenUrl || share.caption || share.squareUrl || share.storyUrl);
}

/**
 * Share items stay with the episode in this guest's link: once the first live
 * render for the link has filled them they are frozen, so a later poll can
 * never swap in another episode's caption or images. Deletion still merges.
 */
export function mergeShare(current: GuestShareFields, incoming: GuestShareFields): GuestShareFields {
  return shareHasItems(current) ? current : incoming;
}

function StepIcon({ state }: { state: GuestProgressStep['state'] }) {
  if (state === 'done') {
    return (
      <span
        aria-hidden="true"
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-emerald-600 text-white"
      >
        <svg viewBox="0 0 20 20" fill="currentColor" className="h-4 w-4">
          <path d="M8 13.6 4.4 10l1.5-1.5L8 10.6l6.1-6.1L15.6 6 8 13.6z" />
        </svg>
      </span>
    );
  }
  if (state === 'current') {
    return (
      <span
        aria-hidden="true"
        className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full border-2 border-gray-900"
      >
        <span className="h-2 w-2 rounded-full bg-gray-900" />
      </span>
    );
  }
  return <span aria-hidden="true" className="h-7 w-7 shrink-0 rounded-full border-2 border-gray-300" />;
}

export default function GuestProgressView({ initial, token }: { initial: GuestProgress; token: string }) {
  const [view, setView] = useState<GuestProgress>(initial);
  const [deletion, setDeletion] = useState<GuestDeletion>(initial.deletion);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch('/api/guest/progress', { cache: 'no-store' });
      if (!res.ok) return;
      const json = (await res.json()) as { progress?: GuestProgress };
      if (!json.progress) return;
      const next = json.progress;
      setView((prev) => ({
        ...next,
        share: mergeShare(prev.share, next.share),
      }));
      setDeletion((current) => mergeDeletion(current, next.deletion));
    } catch {
      // Best-effort refresh only; the guest never sees an error for it.
    }
  }, []);

  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh();
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  const helpHref = view.help ? view.help.href : '#get-help';
  const hasShare = Boolean(view.share.listenUrl || view.share.caption || view.share.squareUrl || view.share.storyUrl);

  return (
    <div className="space-y-5">
      <div>
        {view.finished ? (
          <>
            <h1 className="text-2xl font-bold">Your part is finished.</h1>
            <p className="mt-2 text-base text-gray-700">
              You do not need to do anything else. We will take it from here.
            </p>
          </>
        ) : (
          <>
            <h1 className="text-2xl font-bold">Your interview is not finished yet.</h1>
            <p className="mt-2 text-base text-gray-700">
              Open your private link again to pick up where you left off.
            </p>
            <a
              href="/api/guest/progress?continue=interview"
              className="mt-3 inline-flex min-h-[44px] items-center rounded-xl bg-gray-900 px-4 text-base font-semibold text-white hover:bg-black"
            >
              Continue my interview
            </a>
          </>
        )}
      </div>

      <a href={helpHref} className="inline-flex min-h-[44px] items-center text-base font-semibold underline">
        Get help
      </a>

      <section aria-labelledby="steps-heading" className="rounded-2xl border border-gray-200 p-4">
        <h2 id="steps-heading" className="text-lg font-bold">
          Where your episode is
        </h2>
        <ol className="mt-3 space-y-3">
          {view.steps.map((step) => (
            <li
              key={step.key}
              aria-current={step.state === 'current' ? 'step' : undefined}
              className="flex items-center gap-3"
            >
              <StepIcon state={step.state} />
              <span
                className={
                  step.state === 'upcoming' ? 'text-base text-gray-500' : 'text-base font-semibold text-gray-900'
                }
              >
                {step.label}
              </span>
            </li>
          ))}
        </ol>
      </section>

      {view.live ? (
        hasShare ? (
          <ShareKit share={view.share} />
        ) : (
          <section className="rounded-2xl border border-gray-200 p-4">
            <h2 className="text-lg font-bold">Your episode is live</h2>
          </section>
        )
      ) : null}

      <DeleteVoicePanel token={token} deletion={deletion} onDeletion={setDeletion} />

      <section id="get-help" aria-labelledby="get-help-heading" className="rounded-2xl border border-gray-200 p-4">
        <h2 id="get-help-heading" className="text-lg font-bold">
          Get help
        </h2>
        {view.help ? (
          <p className="mt-2 text-base">
            Questions about your recording or this page? Reach the show at{' '}
            <a href={view.help.href} className="font-semibold underline">
              {view.help.display}
            </a>
            .
          </p>
        ) : (
          <p className="mt-2 text-base">
            Questions about your recording or this page? Reply to the message that sent you this link and ask for
            help. You can ask for a new link the same way.
          </p>
        )}
      </section>
    </div>
  );
}
