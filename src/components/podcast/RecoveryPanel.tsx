'use client';

/**
 * Operator recovery panel for one episode. Shown inside the episode drawer
 * for operator sessions only.
 *
 * It shows the last successful event, the failed step, the likely cause, the
 * next scheduled retry, and at most one safe action: Resume upload, Refresh
 * link or Resend to this guest. Missing values render "unknown", never zero.
 *
 * The panel posts only the recover_requested event to /api/podcast/recover.
 * It never changes a job row and never messages a guest; messages go through
 * the engine and Convert and Flow. The action button stays off while a
 * request is in flight, while the case already has an action with no result
 * yet (the engine's pending outcome included), and after this panel sent one
 * request, so the same step cannot run twice.
 */

import { useState } from 'react';
import { Loader2 } from 'lucide-react';
import { absoluteTime, relativeTime } from '@/lib/podcast/format';

export type RecoveryAction = 'resume_upload' | 'refresh_link' | 'resend_delivery';

export interface RecoveryActionRecord {
  action: string | null;
  by: string | null;
  at: string | null;
  result: string | null;
}

export interface RecoverySnapshot {
  caseId: string | null;
  action: RecoveryAction | null;
  lastSuccessfulEvent: { label: string | null; at: string | null } | null;
  failedStep: string | null;
  likelyCause: string | null;
  nextRetryAt: string | null;
  lastAction: RecoveryActionRecord | null;
}

export interface RecoveryPanelProps {
  jobId: string;
  recovery?: RecoverySnapshot | null;
  onRequested?: () => void;
}

export const RECOVERY_ACTION_LABELS: Record<RecoveryAction, string> = {
  resume_upload: 'Resume upload',
  refresh_link: 'Refresh link',
  resend_delivery: 'Resend to this guest',
};

export function isRecoveryAction(value: string | null | undefined): value is RecoveryAction {
  return value === 'resume_upload' || value === 'refresh_link' || value === 'resend_delivery';
}

/**
 * True while an action has started but the engine has recorded no result yet.
 * journey.py writes outcome 'pending' while it runs, so 'pending', null and an
 * empty result all mean running and keep the button off.
 */
export function isRecoveryActionRunning(lastAction: RecoveryActionRecord | null | undefined): boolean {
  if (!lastAction) return false;
  const result = (lastAction.result ?? '').trim().toLowerCase();
  return result.length === 0 || result === 'pending';
}

function actionLabelOf(action: string | null | undefined): string {
  if (!action) return 'unknown';
  return isRecoveryAction(action) ? RECOVERY_ACTION_LABELS[action] : action;
}

function orUnknown(value: string | null | undefined): string {
  const trimmed = (value ?? '').trim();
  return trimmed.length > 0 ? trimmed : 'unknown';
}

function whenText(iso: string | null | undefined): string {
  if (!iso) return '';
  return relativeTime(iso) || absoluteTime(iso) || iso;
}

export default function RecoveryPanel({ jobId, recovery, onRequested }: RecoveryPanelProps) {
  const [submitting, setSubmitting] = useState(false);
  const [sentJobId, setSentJobId] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ jobId: string; ok: boolean; message: string } | null>(null);

  const sent = sentJobId === jobId;
  const visibleFeedback = feedback && feedback.jobId === jobId ? feedback : null;
  const caseId = recovery?.caseId ?? null;
  const rawAction = recovery?.action ?? null;
  const action: RecoveryAction | null = isRecoveryAction(rawAction) ? rawAction : null;
  const actionLabel = action ? RECOVERY_ACTION_LABELS[action] : null;
  const lastAction = recovery?.lastAction ?? null;
  const lastEvent = recovery?.lastSuccessfulEvent ?? null;
  const nextRetryAt = recovery?.nextRetryAt ?? null;
  const actionRunning = isRecoveryActionRunning(lastAction);
  const canAct = Boolean(caseId && action && actionLabel) && !submitting && !sent && !actionRunning;

  const submit = async () => {
    if (!canAct || !caseId || !action) return;
    setSubmitting(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/podcast/recover', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId, caseId, action }),
      });
      const json = (await res.json().catch(() => null)) as
        | { accepted?: boolean; by?: string | null; error?: string }
        | null;
      if (!res.ok || !json?.accepted) {
        setFeedback({
          jobId,
          ok: false,
          message: json?.error ?? 'The recovery request was not accepted.',
        });
      } else {
        setSentJobId(jobId);
        const who = json.by ? ` by ${json.by}` : '';
        setFeedback({ jobId, ok: true, message: `Requested${who}. The engine will pick it up.` });
        onRequested?.();
      }
    } catch {
      setFeedback({ jobId, ok: false, message: 'Could not reach the server. Nothing was sent.' });
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section aria-label="Recovery" className="rounded-2xl border border-gray-200 bg-white p-4">
      <div className="flex items-center justify-between">
        <h3 className="text-sub-heading text-gray-900">Recovery</h3>
        <span className="text-label text-gray-500">Operator</span>
      </div>
      <dl className="mt-3 grid grid-cols-1 gap-x-4 gap-y-2 sm:grid-cols-2">
        <div>
          <dt className="text-label text-gray-500">Last successful event</dt>
          <dd className="text-body text-gray-900">
            {lastEvent ? (
              <>
                <span>{orUnknown(lastEvent.label)}</span>
                {lastEvent.at ? (
                  <span
                    className="timestamp-only ml-2 font-mono text-gray-500"
                    title={absoluteTime(lastEvent.at)}
                  >
                    {whenText(lastEvent.at)}
                  </span>
                ) : null}
              </>
            ) : (
              'unknown'
            )}
          </dd>
        </div>
        <div>
          <dt className="text-label text-gray-500">Failed step</dt>
          <dd className="font-mono text-caption text-gray-700">{orUnknown(recovery?.failedStep)}</dd>
        </div>
        <div>
          <dt className="text-label text-gray-500">Likely cause</dt>
          <dd className="text-body text-gray-900">{orUnknown(recovery?.likelyCause)}</dd>
        </div>
        <div>
          <dt className="text-label text-gray-500">Next scheduled retry</dt>
          <dd
            className="text-body text-gray-900"
            title={nextRetryAt ? absoluteTime(nextRetryAt) || undefined : undefined}
          >
            {nextRetryAt ? whenText(nextRetryAt) : 'unknown'}
          </dd>
        </div>
        <div className="sm:col-span-2">
          <dt className="text-label text-gray-500">Last recovery action</dt>
          <dd className="text-body text-gray-900">
            {lastAction ? (
              <>
                {actionLabelOf(lastAction.action)}
                {' by '}
                {orUnknown(lastAction.by)}
                {lastAction.at ? (
                  <span
                    className="timestamp-only ml-2 font-mono text-gray-500"
                    title={absoluteTime(lastAction.at)}
                  >
                    {whenText(lastAction.at)}
                  </span>
                ) : null}
                {': '}
                {actionRunning ? 'running' : lastAction.result ? orUnknown(lastAction.result) : 'unknown'}
              </>
            ) : (
              'No recovery action yet.'
            )}
          </dd>
        </div>
      </dl>
      <div className="mt-4 flex flex-wrap items-center gap-3">
        {action && actionLabel ? (
          <button
            type="button"
            onClick={submit}
            disabled={!canAct}
            aria-busy={submitting}
            className="inline-flex items-center gap-2 rounded-xl bg-brand-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-brand-700 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {submitting ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
            {submitting ? 'Sending...' : actionLabel}
          </button>
        ) : (
          <span className="text-caption text-gray-500">
            No safe recovery action is available for this episode.
          </span>
        )}
        {actionRunning && !sent ? (
          <span className="text-caption text-gray-500">
            An action already started for this case. The button turns on after the engine records a
            result.
          </span>
        ) : null}
      </div>
      {visibleFeedback ? (
        <p
          role="status"
          aria-live="polite"
          className={`mt-3 text-caption ${visibleFeedback.ok ? 'text-emerald-700' : 'text-red-700'}`}
        >
          {visibleFeedback.message}
        </p>
      ) : null}
    </section>
  );
}
