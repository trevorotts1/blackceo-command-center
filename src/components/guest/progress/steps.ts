/**
 * F35 guest receipt and progress: the four guest-facing steps, mapped from
 * the engine stage words in src/lib/podcast/stages.ts (the single stage
 * taxonomy). No stage word is typed a second time here.
 *
 * Client-safe: stages.ts has no node-only imports.
 */

import { PIPELINE_ORDER } from '@/lib/podcast/stages';
import type { GuestProgressStep, GuestStepKey, GuestStepState } from './types';

export const GUEST_STEP_LABELS: Record<GuestStepKey, string> = {
  received: 'Received',
  in_production: 'In production',
  publishing: 'Publishing',
  ready: 'Ready',
};

const STEP_ORDER: GuestStepKey[] = ['received', 'in_production', 'publishing', 'ready'];

/** Bucket one pipeline stage word onto the four guest steps. */
export function stepKeyForStage(stage: string | null | undefined): GuestStepKey | null {
  if (!stage) return null;
  const index = PIPELINE_ORDER.indexOf(stage as (typeof PIPELINE_ORDER)[number]);
  if (index < 0) return null;
  if (index <= 0) return 'received'; // received
  if (index <= 5) return 'in_production'; // researching, writing, in_qc, generating_art, producing_audio
  if (index <= 7) return 'publishing'; // publishing, enrolling
  return 'ready'; // complete
}

/**
 * Current step for a job status. Holding and failed states are never shown to
 * a guest as errors: they keep the stage the job will resume at.
 */
function currentStepIndex(status: string | null, resumeStage: string | null): number {
  if (status === 'complete') return STEP_ORDER.length - 1;
  let stage: string | null = status;
  if (!stage || stage === 'queued_credit_out' || stage === 'failed' || stage === 'blocked_standing') {
    stage = resumeStage;
  }
  const key = stepKeyForStage(stage);
  return key ? STEP_ORDER.indexOf(key) : 0;
}

export function buildGuestSteps(status: string | null, resumeStage: string | null): GuestProgressStep[] {
  const current = currentStepIndex(status, resumeStage);
  const live = status === 'complete';
  return STEP_ORDER.map((key, i) => {
    let state: GuestStepState = 'upcoming';
    if (i < current) state = 'done';
    else if (i === current) state = live ? 'done' : 'current';
    return { key, label: GUEST_STEP_LABELS[key], state };
  });
}
