'use client';

/**
 * Stage pill (design Section 4.5 and 7.2): light tinted background plus
 * strong text of the same hue, rounded-full, text-badge scale. Stage is
 * never conveyed by color alone; the pill always carries its text label and
 * the distinct icon where specified (Section 14). F29: when the job gate is
 * not `none`, the plain gate label is shown beside the stage pill.
 */

import { AlertTriangle, CheckCircle2, PauseCircle } from 'lucide-react';
import { gateLabel, stageMetaFor } from '@/lib/podcast/stages';
import type { PodcastGate, PodcastStatus, QueueState } from '@/lib/podcast/types';

export default function StagePill({
  status,
  queueState,
  gate,
  showRaw,
}: {
  status: PodcastStatus;
  queueState: QueueState;
  gate?: PodcastGate | null;
  showRaw?: boolean;
}) {
  const meta = stageMetaFor(status, queueState);
  const gateText = gateLabel(gate);
  return (
    <>
      <span
        className={`inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-badge whitespace-nowrap ${meta.pillClass}`}
      >
        {meta.icon === 'check' && <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />}
        {meta.icon === 'pause' && <PauseCircle className="h-3.5 w-3.5" aria-hidden="true" />}
        {meta.icon === 'alert' && <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />}
        <span>{meta.clientLabel}</span>
        {showRaw && <span className="font-mono text-xs opacity-70">{meta.rawStatus}</span>}
      </span>
      {gateText ? (
        <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2.5 py-0.5 text-badge whitespace-nowrap text-amber-700">
          <span>{gateText}</span>
        </span>
      ) : null}
    </>
  );
}
