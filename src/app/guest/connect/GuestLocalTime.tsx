'use client';

import { useEffect, useState } from 'react';

/**
 * Show a timestamp in the guest's own time zone (F24: the Roundtable deadline
 * is shown in the guest's own time zone). The server cannot know the guest's
 * zone, so the UTC value renders first and the browser's locale and zone
 * replace it on hydration.
 */
export default function GuestLocalTime({ iso }: { iso: string }) {
  const [local, setLocal] = useState('');

  useEffect(() => {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return;
    try {
      setLocal(date.toLocaleString(undefined, { dateStyle: 'full', timeStyle: 'short' }));
    } catch {
      setLocal(date.toLocaleString());
    }
  }, [iso]);

  const utcFallback = `${iso.replace('T', ' ').slice(0, 16)} UTC`;

  return (
    <time dateTime={iso} suppressHydrationWarning>
      {local || utcFallback}
    </time>
  );
}
