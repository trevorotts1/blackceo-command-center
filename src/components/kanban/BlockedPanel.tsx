'use client';

/**
 * BlockedPanel — FIX 51a (W18b-B1) — extracted from MissionQueue.tsx.
 *
 * The "block transparency panel" on the card face: audience badge, block
 * reason, QC gaps list, next-step line, and the U061 heal-attempts indicator.
 * FIX 51 (master Part 8) gives the presentation parent card the same face, so
 * the panel is shared instead of duplicated.
 *
 * Renders NOTHING (null) unless the task is blocked AND carries at least one
 * block field — identical gating to the original inline block.
 */

import type { Task } from '@/lib/types';
import { explainBlock, whoFixesText } from '@/lib/block-explanations';

/**
 * FIX 51b — the panel reads exactly these fields, so the prop is the
 * structural subset instead of the full Task: a presentation parent card
 * (PresentationParentCard.tsx) renders the SAME panel from its narrower
 * face row without fabricating a complete Task. Every full Task still
 * satisfies this type unchanged.
 */
export type BlockedPanelTask = Pick<
  Task,
  'status' | 'block_reason' | 'block_gaps' | 'block_needs' | 'block_audience' | 'dispatch_attempts'
> & {
  /** E5 — needed for the Try again / Tell support buttons; a narrower face
   *  row may omit it, in which case the buttons are simply not rendered. */
  id?: string;
};

export function BlockedPanel({ task }: { task: BlockedPanelTask }) {
  if (!(task.status === 'blocked' && (task.block_reason || task.block_needs || task.block_audience))) {
    return null;
  }

  // E2: a machine reason gets the client-facing table's words; a block whose
  // reason is already a plain sentence falls through to the stored text.
  const explained = explainBlock(task.block_reason);

  return (
    <div className="mb-3 rounded-lg border border-red-100 bg-red-50 px-3 py-2 text-xs space-y-1"
      data-testid="card-face-blocked-panel">
      {/* Audience badge */}
      {task.block_audience && (
        <div className="flex items-center gap-1.5">
          <span
            className={`inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold uppercase tracking-wide ${
              task.block_audience === 'SYSTEM'
                ? 'bg-purple-100 text-purple-700'
                : 'bg-red-100 text-red-700'
            }`}
          >
            {task.block_audience === 'SYSTEM' ? 'Paused — a problem on our side' : 'Waiting on you'}
          </span>
        </div>
      )}
      {/* Block reason — the table's words for a machine reason (E2) */}
      {explained ? (
        <p className="text-red-700 font-medium leading-snug line-clamp-2" data-testid="card-face-blocked-reason">
          {explained.happened}
        </p>
      ) : (
        task.block_reason && (
          <p className="text-red-700 font-medium leading-snug line-clamp-2">
            {task.block_reason}
          </p>
        )
      )}
      {/* Gaps */}
      {task.block_gaps && (() => {
        try {
          const gaps: string[] = JSON.parse(task.block_gaps as string);
          if (gaps.length > 0) {
            return (
              <ul className="list-disc list-inside text-red-600 space-y-0.5 pl-0.5">
                {gaps.slice(0, 3).map((g, i) => (
                  <li key={i} className="line-clamp-1">{g}</li>
                ))}
              </ul>
            );
          }
        } catch { /* malformed JSON — skip */ }
        return null;
      })()}
      {/* Needs / resolution action — the table's words and WHO fixes it (E2) */}
      {explained ? (
        <p className="text-red-600 italic leading-snug line-clamp-2" data-testid="card-face-blocked-who">
          {explained.who === 'you' ? explained.best : whoFixesText(explained.who)}
        </p>
      ) : (
        task.block_needs && (
          <p className="text-red-600 italic leading-snug line-clamp-2">
            Next step: {task.block_needs}
          </p>
        )
      )}
      {/* E5 — our-side stops: two buttons, never a support ticket the client
          has to guess how to open. "Nothing for you to do." stops show none. */}
      {task.id && explained?.who === 'support' && (
        <div className="flex items-center gap-2 pt-0.5" data-testid="card-face-support-actions">
          <button
            type="button"
            className="rounded border border-red-300 bg-white px-2 py-0.5 text-[10px] font-medium text-red-700"
            onClick={() => { void fetch(`/api/tasks/${task.id}/resume`, { method: 'POST' }); }}
          >
            Try again
          </button>
          <button
            type="button"
            className="rounded border border-red-300 bg-white px-2 py-0.5 text-[10px] font-medium text-red-700"
            onClick={() => { void fetch(`/api/tasks/${task.id}/tell-support`, { method: 'POST' }); }}
          >
            Tell support
          </button>
        </div>
      )}
      {/* U061 — compact heal indicator on the card face only (detail in the modal) */}
      {typeof task.dispatch_attempts === 'number' && task.dispatch_attempts > 0 && (
        <p className="text-red-600 font-medium" data-testid="card-face-heal-attempts">
          Trying again automatically (try {task.dispatch_attempts})
        </p>
      )}
    </div>
  );
}

export default BlockedPanel;
