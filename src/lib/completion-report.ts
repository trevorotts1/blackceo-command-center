/**
 * completion-report.ts — the four-line report every agent ends a task with
 * (CORE-16, plan section 8.2):
 *
 *   TASK_COMPLETE: <one sentence: what was done>
 *   WHERE:         <the file, link or place the owner can find it>
 *   NEEDS OWNER:   none | <one plain question, with the recommended answer>
 *   NEXT:          none | <one suggested next step for the company>
 *
 * One reader, one store. The card is the only record: the whole report rides
 * with the completion summary in the `task_completed` event, and a NEEDS OWNER
 * line that is not "none" opens ONE question in the existing owner-question
 * store (which owns the code, the one push and the reminder policy — this
 * module never sends anything).
 *
 * A one-line report (an older agent, an older box) is still a valid completion:
 * the first line is the summary and every other field stays empty.
 */
import { openOwnerQuestion } from '@/lib/owner-questions';

export interface CompletionReport {
  summary: string;
  where: string | null;
  needsOwner: string | null;
  next: string | null;
}

const NONE = /^(none|n\/a|no|nothing)\b\.?$/i;

function lineOf(message: string, label: string): string | null {
  const m = message.match(new RegExp(`^${label}:\\s*(.+)$`, 'im'));
  const v = m?.[1]?.trim() ?? '';
  if (!v || NONE.test(v)) return null;
  return v.slice(0, 500);
}

export function parseCompletionReport(message: string | null | undefined): CompletionReport | null {
  const text = String(message ?? '');
  const first = text.match(/TASK_COMPLETE:\s*(.+)/i);
  if (!first) return null;
  return {
    summary: first[1].trim().slice(0, 500),
    where: lineOf(text, 'WHERE'),
    needsOwner: lineOf(text, 'NEEDS OWNER'),
    next: lineOf(text, 'NEXT'),
  };
}

/** The text stored with the completion summary: the whole report, line for line. */
export function renderCompletionReport(report: CompletionReport): string {
  return [
    report.summary,
    report.where ? `WHERE: ${report.where}` : null,
    report.needsOwner ? `NEEDS OWNER: ${report.needsOwner}` : null,
    report.next ? `NEXT: ${report.next}` : null,
  ]
    .filter(Boolean)
    .join('\n');
}

/**
 * Open the card's one owner question for a NEEDS OWNER line. The partial unique
 * index (task_id, kind) WHERE answered_at IS NULL makes this idempotent: a
 * second completion for the same card finds the existing row, never a second
 * question. Never throws — a completion must not fail over its report.
 */
export function openNeedsOwnerQuestion(taskId: string, taskTitle: string, question: string): void {
  try {
    openOwnerQuestion({
      taskId,
      kind: 'owner_block',
      question: question.slice(0, 500),
      recommendation: `I recommend: let me continue with my best judgment on "${
        (taskTitle ?? '').trim().slice(0, 80) || 'this task'
      }" while you decide. Reply with what you want instead and I will follow it.`,
    });
  } catch (err) {
    console.error('[completion-report] NEEDS OWNER question failed (non-fatal):', (err as Error).message);
  }
}
