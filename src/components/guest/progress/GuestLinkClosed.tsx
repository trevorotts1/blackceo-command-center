'use client';

/**
 * F35 closed-link screens (step 7).
 *
 * An expired link shows how to reach support and how to ask for a new link,
 * and keeps the "Delete my voice" path working after the interview link
 * expires. A link that is unknown or was replaced says how to get a new link
 * and shows nothing about any guest.
 */

import { useState } from 'react';
import DeleteVoicePanel from './DeleteVoicePanel';
import type { GuestDeletion, GuestHelp } from './types';

export default function GuestLinkClosed({
  kind,
  showName,
  help,
  deletion,
  token,
}: {
  kind: 'expired' | 'gone';
  showName: string | null;
  help: GuestHelp | null;
  deletion: GuestDeletion;
  token: string | null;
}) {
  const [current, setCurrent] = useState<GuestDeletion>(deletion);
  const helpHref = help ? help.href : '#get-help';

  return (
    <div className="space-y-5">
      {kind === 'expired' ? (
        <div>
          <h1 className="text-2xl font-bold">This link has expired</h1>
          <p className="mt-2 text-base text-gray-700">
            This private link no longer opens{showName ? ' your page for ' + showName : ''}. Your answers and your
            recording are safe.
          </p>
        </div>
      ) : (
        <div>
          <h1 className="text-2xl font-bold">This link does not work</h1>
          <p className="mt-2 text-base text-gray-700">
            A newer link may have replaced it. Check your messages for the newest link from the show.
          </p>
        </div>
      )}

      <a href={helpHref} className="inline-flex min-h-[44px] items-center text-base font-semibold underline">
        Get help
      </a>

      <section className="rounded-2xl border border-gray-200 p-4">
        <h2 className="text-lg font-bold">Ask for a new link</h2>
        <p className="mt-2 text-base">
          Reply to the message that sent you this link and ask for a new one. Your progress is kept.
        </p>
      </section>

      <section id="get-help" aria-labelledby="closed-help-heading" className="rounded-2xl border border-gray-200 p-4">
        <h2 id="closed-help-heading" className="text-lg font-bold">
          Get help
        </h2>
        {help ? (
          <p className="mt-2 text-base">
            Reach the show at{' '}
            <a href={help.href} className="font-semibold underline">
              {help.display}
            </a>
            .
          </p>
        ) : (
          <p className="mt-2 text-base">
            To reach support, reply to the message that sent you this link and tell us you need help.
          </p>
        )}
      </section>

      {kind === 'expired' && token ? (
        <DeleteVoicePanel token={token} deletion={current} onDeletion={setCurrent} />
      ) : null}
    </div>
  );
}
