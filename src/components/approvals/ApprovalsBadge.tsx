'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { Inbox } from 'lucide-react';

/**
 * "N approvals waiting" — links to /approvals. The number is E7's one
 * "waiting on you" list (`/api/attention`: approvals, questions, campaigns,
 * social posts and blocked launch steps). A box that does not yet serve that
 * route falls back to the approvals counter. Hidden when nothing waits or the
 * count cannot be read.
 */
export function ApprovalsBadge() {
  const [count, setCount] = useState(0);
  useEffect(() => {
    let alive = true;
    const load = async () => {
      const read = async (url: string, field: 'count' | 'pending_count'): Promise<number | null> => {
        try {
          const res = await fetch(url, { cache: 'no-store' });
          if (!res.ok) return null;
          const body = (await res.json()) as Record<string, unknown>;
          return typeof body[field] === 'number' ? (body[field] as number) : null;
        } catch { return null; }
      };
      const total = (await read('/api/attention', 'count')) ?? (await read('/api/approval-requests?status=pending', 'pending_count'));
      if (alive && typeof total === 'number') setCount(total);
    };
    void load();
    const timer = setInterval(load, 60_000);
    return () => { alive = false; clearInterval(timer); };
  }, []);
  if (count < 1) return null;
  const label = `${count} approval${count === 1 ? '' : 's'} waiting`;
  return (
    <Link
      href="/approvals"
      aria-label={label}
      title={label}
      data-testid="approvals-badge"
      className="flex items-center gap-2 px-3 py-1.5 bg-amber-50 border border-amber-300 rounded-lg text-amber-900 hover:bg-amber-100 text-sm font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
    >
      <Inbox className="w-4 h-4" />
      <span>{label}</span>
    </Link>
  );
}
