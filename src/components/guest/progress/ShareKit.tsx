'use client';

/**
 * F35 share area (step 4): when the episode is live, Listen, Copy caption
 * and Download images sit together, filled from the share kit fields when
 * they exist. Every value is a public link or plain caption text: the server
 * already refused anything shaped like a private guest link, and nothing in
 * this block ever shows the guest's own private link.
 */

import { useState } from 'react';
import type { GuestShareFields } from './types';

const BUTTON =
  'inline-flex min-h-[44px] items-center rounded-xl border border-gray-300 px-4 text-base font-semibold text-gray-900 hover:bg-gray-50';
const PRIMARY =
  'inline-flex min-h-[44px] items-center rounded-xl bg-gray-900 px-4 text-base font-semibold text-white hover:bg-black';

export default function ShareKit({ share }: { share: GuestShareFields }) {
  const [copied, setCopied] = useState(false);
  const [manual, setManual] = useState(false);

  const hasImages = Boolean(share.squareUrl || share.storyUrl);
  const hasLinks = Boolean(share.listenUrl || share.caption || hasImages);
  if (!hasLinks) return null;

  const copyCaption = async () => {
    if (!share.caption) return;
    try {
      await navigator.clipboard.writeText(share.caption);
      setCopied(true);
      setManual(false);
      window.setTimeout(() => setCopied(false), 2500);
    } catch {
      // Clipboard blocked: show the text so the guest can copy it by hand.
      setCopied(false);
      setManual(true);
    }
  };

  return (
    <section aria-labelledby="share-heading" className="rounded-2xl border border-gray-200 p-4">
      <h2 id="share-heading" className="text-lg font-bold">
        Your episode is live
      </h2>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        {share.listenUrl ? (
          <a href={share.listenUrl} target="_blank" rel="noreferrer" className={PRIMARY}>
            Listen
          </a>
        ) : null}
        {share.caption ? (
          <button type="button" onClick={copyCaption} className={BUTTON}>
            {copied ? 'Copied' : 'Copy caption'}
          </button>
        ) : null}
      </div>
      {share.caption && manual ? (
        <textarea
          readOnly
          aria-label="Episode caption"
          value={share.caption}
          rows={4}
          className="mt-3 w-full rounded-xl border border-gray-300 p-3 text-base"
        />
      ) : null}
      {hasImages ? (
        <div className="mt-4">
          <p className="text-base font-semibold">Download images</p>
          <div className="mt-1 flex flex-wrap gap-3">
            {share.squareUrl ? (
              <a href={share.squareUrl} target="_blank" rel="noreferrer" className={BUTTON}>
                Square image
              </a>
            ) : null}
            {share.storyUrl ? (
              <a href={share.storyUrl} target="_blank" rel="noreferrer" className={BUTTON}>
                Story image
              </a>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
