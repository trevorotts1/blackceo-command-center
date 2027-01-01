/**
 * F35 guest receipt and progress: shapes shared by the page, the API routes
 * and the client components. Pure types only, safe for the browser bundle.
 */

/** The four guest-facing steps, mapped from the engine stage words. */
export type GuestStepKey = 'received' | 'in_production' | 'publishing' | 'ready';

export type GuestStepState = 'done' | 'current' | 'upcoming';

export interface GuestProgressStep {
  key: GuestStepKey;
  label: string;
  state: GuestStepState;
}

/** Share area fields. Every URL is public-only; a private guest link never lands here. */
export interface GuestShareFields {
  listenUrl: string | null;
  caption: string | null;
  squareUrl: string | null;
  storyUrl: string | null;
}

export type GuestDeletionStatus = 'none' | 'requested' | 'deleted';

export interface GuestDeletion {
  status: GuestDeletionStatus;
  /** Time by which the recording is due to be deleted (ISO or engine time). */
  dueAt: string | null;
  /** Time the deletion finished, for the "Deleted on" line. */
  deletedAt: string | null;
}

/** The show's help contact, when this box has one configured. */
export interface GuestHelp {
  href: string;
  display: string;
}

/** Everything the receipt and progress screen shows for one invited guest. */
export interface GuestProgress {
  showName: string | null;
  hostName: string | null;
  /** True once the guest's answers and a usable recording are saved. */
  finished: boolean;
  steps: GuestProgressStep[];
  /** True when the episode is live. */
  live: boolean;
  share: GuestShareFields;
  deletion: GuestDeletion;
  help: GuestHelp | null;
}

/** Body of POST /api/guest/delete-voice (also returned as the receipt). */
export interface DeleteVoiceReceipt {
  requestedAt: string;
  dueAt: string;
  alreadyDeleted?: boolean;
  deletedAt?: string | null;
}
