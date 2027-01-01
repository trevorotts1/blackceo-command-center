'use client';

/**
 * Episode row (design Section 7.3) with the F50 episode card fields and the
 * F29 product, guest sample and audio progress labels.
 *
 * Published and Delivered are shown apart: once the episode is live the
 * card says "Published: Live on Podbean", and a separate delivered line says
 * how many guests were reached and what failed, for example "Delivered: 3
 * of 4 guests reached · 1 email bounced". A missing delivery table shows
 * "unknown", never zero. The card also names the title, the verified client
 * or show name, the format, guest readiness, time in this stage, the next
 * action and the owner. F29 adds a small product label (Basic, Duo or
 * Roundtable), the gate label through StagePill, one sample line per guest
 * and the Queued or Generating audio line. Technical details stay in the
 * operator drawer.
 */

import { ChevronRight } from 'lucide-react';
import StagePill from './StagePill';
import ProgressMeter from './ProgressMeter';
import type {
  AudioProgress,
  ClientDeliverySummary,
  ClientDestination,
  ClientJob,
  GuestSummary,
  OperatorJob,
  PodcastProduct,
} from '@/lib/podcast/types';
import { AUDIO_PROGRESS_LABELS, MODE_LABELS, PRODUCT_LABELS, STYLE_LABELS } from '@/lib/podcast/stages';
import {
  absoluteTime,
  avatarGradientIndex,
  displayName,
  initialsOf,
  parseEngineTime,
  relativeTime,
} from '@/lib/podcast/format';

export type AnyJob = ClientJob & Partial<Pick<OperatorJob,
  'costAccruedUsd' | 'attemptCount' | 'writingModel' | 'failedStep' | 'storage'>>;

/** F29: small product label: Basic, Duo or Roundtable. */
export function productCopy(product: PodcastProduct | string | null | undefined): string {
  return PRODUCT_LABELS[product as PodcastProduct] ?? PRODUCT_LABELS.basic;
}

/** F29: one guest's sample line. "Sample ready" once sample_state is ready. */
export function guestSampleCopy(guest: Pick<GuestSummary, 'sampleState'>): string {
  return guest.sampleState === 'ready' ? 'Sample ready' : 'Sample not ready';
}

/** F29: state from audio-progress.json: Queued, Generating or In progress. */
export function audioStateCopy(progress: AudioProgress | null | undefined): string {
  if (!progress) return 'unknown';
  return AUDIO_PROGRESS_LABELS[progress.state] ?? 'In progress';
}

/** F29: turns done from audio-progress.json. Unknown is never zero. */
export function audioTurnsCopy(progress: AudioProgress | null | undefined): string {
  if (!progress || progress.turnsDone === null || progress.turnsDone === undefined) {
    return 'turns unknown';
  }
  if (progress.turnsTotal === null || progress.turnsTotal === undefined) {
    return `${progress.turnsDone} turns done`;
  }
  return `${progress.turnsDone} of ${progress.turnsTotal} turns done`;
}

/** F29: time of the last audio progress. A long render that keeps moving is not an error. */
export function audioLastProgressCopy(progress: AudioProgress | null | undefined): string {
  if (!progress || !progress.lastProgress) return 'unknown';
  const rel = relativeTime(progress.lastProgress);
  return rel || progress.lastProgress;
}

/** Plain format label for the card. */
export function formatLabel(job: Pick<ClientJob, 'mode'>): string {
  return MODE_LABELS[job.mode] ?? job.mode;
}

/** The verified client or show name from destination.json; null when not verified. */
export function verifiedName(destination: ClientDestination | null | undefined): string | null {
  if (!destination || destination.status !== 'ok') return null;
  return destination.clientLabel ?? destination.showName ?? null;
}

/**
 * Delivered line copy from the client-safe delivery counts. A missing table
 * or unreadable record is "unknown", never zero.
 */
export function deliveryCopy(delivery: ClientDeliverySummary | null | undefined): string {
  if (!delivery || delivery.status !== 'known') return 'unknown';
  const reached = delivery.guestsReached;
  const total = delivery.guestsTotal;
  if (reached === null || reached === undefined || total === null || total === undefined) {
    return 'unknown';
  }
  if (total === 0) return 'No guest deliveries yet';
  const parts = [`${reached} of ${total} guests reached`];
  const emailFailed = delivery.failedByChannel?.email ?? 0;
  const smsFailed = delivery.failedByChannel?.sms ?? 0;
  if (emailFailed > 0) parts.push(`${emailFailed} email bounced`);
  if (smsFailed > 0) parts.push(`${smsFailed} text failed`);
  return parts.join(' · ');
}

/** Guest readiness copy. Unknown is never a zero. */
export function guestReadinessCopy(delivery: ClientDeliverySummary | null | undefined): string {
  if (!delivery || delivery.status !== 'known') return 'unknown';
  const total = delivery.guestsTotal;
  const unreached = delivery.guestsUnreached;
  if (total === null || total === undefined || unreached === null || unreached === undefined) {
    return 'unknown';
  }
  if (total === 0) return 'No guest records yet';
  if (unreached === 0) return `All ${total} guests reached`;
  return `${unreached} of ${total} guests not reached`;
}

/** Elapsed time in the current stage, for example "12 min". */
export function stageTimeCopy(iso: string | null | undefined): string {
  const d = parseEngineTime(iso ?? null);
  if (!d) return 'unknown';
  const mins = Math.max(0, Math.floor((Date.now() - d.getTime()) / 60000));
  if (mins < 1) return 'under 1 min';
  if (mins < 60) return `${mins} min`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours} hr`;
  return `${Math.floor(hours / 24)} d`;
}

export interface CardNextStep {
  action: string;
  owner: string;
}

/** The next action and its owner for the card. Null when nothing is due. */
export function nextStepFor(job: AnyJob): CardNextStep | null {
  const deliveryKnown = job.delivery?.status === 'known';
  const unreached = deliveryKnown ? (job.delivery?.guestsUnreached ?? 0) : null;
  if (job.status === 'failed') {
    return { action: 'Repair the failed step', owner: 'Operator' };
  }
  if (job.destination && (job.destination.status === 'missing' || job.destination.status === 'ambiguous')) {
    return { action: 'Confirm the show', owner: 'Operator' };
  }
  if (job.queueState === 'held') {
    return { action: 'Wait for resume', owner: 'Operator' };
  }
  if (unreached !== null && unreached > 0) {
    return { action: 'Resend to this guest', owner: 'Operator' };
  }
  if (job.status === 'complete') {
    if (!deliveryKnown) return { action: 'Check delivery', owner: 'Operator' };
    return null;
  }
  return { action: 'Wait for the engine', owner: 'Engine' };
}

export default function EpisodeRow({
  job,
  operator,
  onOpen,
}: {
  job: AnyJob;
  operator: boolean;
  onOpen: (jobId: string) => void;
}) {
  const name = displayName(job.submitterFirstName, job.submitterLastName);
  const gradient = avatarGradientIndex(job.submitterFirstName, job.submitterLastName);
  const inFlight = job.status !== 'complete' && job.status !== 'failed';
  const contactLine = [job.submitterEmail, job.submitterPhone].filter(Boolean).join(' · ');
  const qcTone =
    (job.attemptCount ?? 0) >= 3
      ? 'bg-red-50 text-red-600'
      : (job.attemptCount ?? 0) === 2
        ? 'bg-amber-50 text-amber-600'
        : 'bg-gray-100 text-gray-600';

  const published = job.status === 'complete';
  const verified = verifiedName(job.destination);
  const unreachedCount =
    job.delivery?.status === 'known' ? (job.delivery.guestsUnreached ?? 0) : null;
  const hasUnreached = (unreachedCount ?? 0) > 0;
  const readiness = guestReadinessCopy(job.delivery);
  const nextStep = nextStepFor(job);
  const stageTime = stageTimeCopy(job.updatedAt);
  const guests = Array.isArray(job.guests) ? job.guests : [];
  const audioProgress = job.audioProgress ?? null;

  return (
    <button
      type="button"
      onClick={() => onOpen(job.jobId)}
      aria-label={`Open episode ${job.episodeTitle ?? 'in progress'} from ${name}${published ? `, live on Podbean, ${deliveryCopy(job.delivery)}` : ''}`}
      className="w-full text-left rounded-xl border border-gray-200 bg-white px-4 py-3 transition-colors hover:border-brand-300 hover:shadow-card focus:outline-none focus:ring-2 focus:ring-brand-500"
    >
      <div className="flex flex-col gap-2 md:grid md:grid-cols-[auto_minmax(0,1.2fr)_minmax(0,1.4fr)_minmax(0,1fr)_auto_auto_auto] md:items-center md:gap-4">
        <div className="flex items-center gap-3 md:contents">
          <span
            className={`avatar-gradient-${gradient} flex h-10 w-10 flex-shrink-0 items-center justify-center rounded-full text-sm font-bold text-white`}
            aria-hidden="true"
          >
            {initialsOf(job.submitterFirstName, job.submitterLastName)}
          </span>
          <div className="min-w-0">
            <div className="text-body font-semibold text-gray-900 truncate">{name}</div>
            {contactLine ? (
              <div className="timestamp-only font-mono text-gray-500 truncate">{contactLine}</div>
            ) : null}
          </div>
        </div>

        <div className="min-w-0">
          {job.episodeTitle ? (
            <div className="text-label font-medium text-gray-900 truncate">{job.episodeTitle}</div>
          ) : (
            <div className="text-label italic text-gray-400">Untitled, in progress</div>
          )}
          <div className="text-caption text-gray-500 truncate">
            {formatLabel(job)} · {STYLE_LABELS[job.style] ?? job.style}
            {' · '}
            {verified ? (
              <span className="text-gray-700">{verified}</span>
            ) : (
              <span className="italic text-gray-400">Show not confirmed</span>
            )}
          </div>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption">
            <span className="rounded-full bg-gray-100 px-2 py-0.5 text-xs font-medium text-gray-700">
              {productCopy(job.product)}
            </span>
            {published ? (
              <span className="font-medium text-emerald-700">Published: Live on Podbean</span>
            ) : null}
            <span
              className={`text-gray-600${hasUnreached ? ' underline decoration-dotted underline-offset-2' : ''}`}
              title={hasUnreached ? 'Opens the guests who were not reached' : 'Guest delivery'}
            >
              Delivered: {deliveryCopy(job.delivery)}
            </span>
            <span className="text-gray-500">Guest readiness: {readiness}</span>
          </div>
          {guests.length > 0 ? (
            <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-caption text-gray-500">
              {guests.map((g) => (
                <span key={g.speakerIndex}>
                  {g.displayName ?? `Guest ${g.speakerIndex}`}: {guestSampleCopy(g)}
                </span>
              ))}
            </div>
          ) : null}
          {audioProgress ? (
            <div className="mt-0.5 text-caption text-gray-500">
              Audio: {audioStateCopy(audioProgress)} · {audioTurnsCopy(audioProgress)} · last progress{' '}
              {audioLastProgressCopy(audioProgress)}
            </div>
          ) : null}
        </div>

        <div className="flex flex-col gap-1.5 md:min-w-[160px]">
          <StagePill status={job.status} queueState={job.queueState} gate={job.gate} />
          {inFlight ? <ProgressMeter status={job.status} /> : null}
        </div>

        <div className="text-caption text-gray-500">
          <div title={absoluteTime(job.createdAt)}>Submitted {relativeTime(job.createdAt)}</div>
          {job.completedAt ? (
            <div title={absoluteTime(job.completedAt)}>Published {relativeTime(job.completedAt)}</div>
          ) : null}
          <div title={absoluteTime(job.updatedAt)}>In this stage {stageTime}</div>
          {nextStep ? (
            <div className="text-gray-600">
              Next: {nextStep.action} · Owner: {nextStep.owner}
            </div>
          ) : null}
        </div>

        {operator ? (
          <div className="flex items-center gap-2 md:flex-col md:items-end md:gap-1">
            <span className="font-mono text-caption text-gray-700 text-right">
              ${(job.costAccruedUsd ?? 0).toFixed(2)}
            </span>
            {(job.attemptCount ?? 0) > 0 ? (
              <span className={`rounded-full px-2 py-0.5 text-xs font-medium ${qcTone}`}>
                QC x{job.attemptCount}
              </span>
            ) : null}
            {job.writingModel ? (
              <span className="text-caption text-gray-400 truncate max-w-[140px]">{job.writingModel}</span>
            ) : null}
            {job.status === 'failed' && job.failedStep ? (
              <span className="font-mono text-xs text-red-600 truncate max-w-[140px]">{job.failedStep}</span>
            ) : null}
          </div>
        ) : (
          <span aria-hidden="true" className="hidden md:block" />
        )}

        <ChevronRight className="hidden h-4 w-4 flex-shrink-0 text-gray-400 md:block" aria-hidden="true" />
      </div>
    </button>
  );
}
