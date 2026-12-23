'use client';

/**
 * FunnelCardLink.tsx (K02): "Open campaign" on a funnel-campaign card, on the
 * card face (TaskCard) and in the card detail (WhoIsWorkingPanel).
 *
 * Renders nothing for a card of any other source, so those cards are unchanged.
 * The link is a native anchor (keyboard reachable, 44px touch target) and the
 * row wraps and breaks words so nothing scrolls sideways at 390px.
 */
import { funnelCardLinkInfo, type FunnelCardTask } from '@/lib/funnel-card-link';

export function FunnelCardLink({
  task,
  variant = 'face',
}: {
  task: FunnelCardTask;
  variant?: 'face' | 'detail';
}) {
  const info = funnelCardLinkInfo(task);
  if (!info) return null;

  return (
    <div
      data-testid="funnel-card-link"
      data-variant={variant}
      className="mb-2 flex min-w-0 max-w-full flex-wrap items-center gap-x-2 gap-y-1"
    >
      <a
        href={info.href}
        onClick={(e) => e.stopPropagation()}
        className="inline-flex min-h-[44px] items-center rounded-full bg-brand-50 px-3 text-xs font-medium text-brand-700 hover:bg-brand-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-500 focus-visible:ring-offset-2"
      >
        Open campaign
      </a>
      {info.runFrom && (
        <span className="min-w-0 break-words text-xs font-medium text-gray-500">{info.runFrom}</span>
      )}
      {info.pieces && (
        <span className="min-w-0 break-words text-xs font-medium text-gray-500">{info.pieces}</span>
      )}
    </div>
  );
}
